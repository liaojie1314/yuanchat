//! 按各视频接收端的 RTCP 丢包反馈调整 Linux 的共享编码器。

use std::collections::HashMap;
use std::sync::{mpsc, OnceLock};
use std::time::Duration;

use gstreamer as gst;
use gstreamer::prelude::*;

pub(crate) const INITIAL_BITRATE: i32 = 256_000;
const MIN: i32 = 100_000;
const MAX: i32 = 512_000;

#[derive(Clone, Copy, PartialEq)]
struct Report {
    loss: f64,
    packets_lost: i64,
    last_sequence: Option<u32>,
    round_trip: f64,
    jitter: f64,
}

fn feedback(reply: &gst::StructureRef, ssrc: u32) -> Option<Report> {
    let local_id = format!("rtp-outbound-stream-stats_{ssrc}");
    for (_, field) in reply.iter() {
        let Ok(report) = field.get::<gst::Structure>() else {
            continue;
        };
        if report.get::<&str>("local-id").ok() != Some(local_id.as_str()) {
            continue;
        }
        let raw = report.get::<gst::Structure>("gst-rtpsource-stats").ok();
        let loss = raw
            .as_ref()
            .and_then(|stats| stats.get::<u32>("rb-fractionlost").ok())
            .map(|fraction| f64::from(fraction) / 256.0)
            .or_else(|| report.get::<f64>("fraction-lost").ok())?;
        if !(0.0..=1.0).contains(&loss) {
            continue;
        }
        return Some(Report {
            loss,
            packets_lost: report
                .get::<i64>("packets-lost")
                .or_else(|_| report.get::<i32>("packets-lost").map(i64::from))
                .ok()?,
            last_sequence: raw
                .as_ref()
                .and_then(|stats| stats.get::<u32>("rb-exthighestseq").ok()),
            round_trip: report.get::<f64>("round-trip-time").unwrap_or_default(),
            jitter: report.get::<f64>("jitter").unwrap_or_default(),
        });
    }
    None
}

fn request((webrtc, payloader): &(gst::Element, gst::Element)) -> Option<Report> {
    let ssrc = payloader
        .property::<gst::Structure>("stats")
        .get::<u32>("ssrc")
        .ok()?;
    let (tx, rx) = mpsc::sync_channel(1);
    let promise = gst::Promise::with_change_func(move |reply| {
        let report = reply.ok().flatten().and_then(|stats| feedback(stats, ssrc));
        let _ = tx.send(report);
    });
    webrtc.emit_by_name::<()>("get-stats", &[&None::<gst::Pad>, &promise]);
    rx.recv_timeout(Duration::from_millis(350)).ok().flatten()
}

#[derive(Default)]
struct Controller {
    reports: HashMap<String, Report>,
    healthy: u8,
}

impl Controller {
    fn sample(&mut self, bitrate: i32, reports: HashMap<String, Report>, peers: usize) -> i32 {
        let mut fresh = false;
        let mut drop_rate = false;
        let mut all_healthy = peers > 0 && reports.len() == peers;
        for (peer, report) in reports {
            let previous = self.reports.get(&peer);
            // 累计值补足接收报告中的瞬时丢包率；比较的分母从上次新报告起算。
            let mut loss = report.loss;
            if let Some(before) = previous {
                let sent = report
                    .last_sequence
                    .zip(before.last_sequence)
                    .map_or(0, |(after, last)| after.saturating_sub(last));
                let lost = report
                    .packets_lost
                    .saturating_sub(before.packets_lost)
                    .max(0);
                if sent > 0 {
                    loss = loss.max(lost as f64 / sent as f64);
                }
            }
            all_healthy &= loss <= 0.02;
            let unchanged = previous == Some(&report);
            if !unchanged {
                fresh = true;
                drop_rate |= loss >= 0.06;
                self.reports.insert(peer, report);
            }
        }
        if drop_rate {
            self.healthy = 0;
            return (bitrate * 3 / 4).max(MIN);
        }
        if !all_healthy {
            self.healthy = 0;
        } else if fresh {
            self.healthy += 1;
            if self.healthy == 3 {
                self.healthy = 0;
                return (bitrate + 32_000).min(MAX);
            }
        }
        bitrate
    }
}

pub(crate) fn monitor(
    encoder: gst::Element,
    video_peers: impl Fn() -> Vec<(String, gst::Element, gst::Element)> + Send + 'static,
) {
    let encoder = encoder.downgrade();
    std::thread::spawn(move || {
        static CAT: OnceLock<gst::DebugCategory> = OnceLock::new();
        let cat = CAT.get_or_init(|| {
            gst::DebugCategory::new(
                "yuanchat-bitrate",
                gst::DebugColorFlags::empty(),
                Some("YuanChat video feedback"),
            )
        });
        let mut controller = Controller::default();
        loop {
            std::thread::sleep(Duration::from_secs(3));
            let Some(encoder) = encoder.upgrade() else {
                break;
            };
            let peers = video_peers();
            let count = peers.len();
            controller
                .reports
                .retain(|id, _| peers.iter().any(|(peer, _, _)| peer == id));
            let reports = peers
                .into_iter()
                .filter_map(|(id, webrtc, payloader)| Some((id, request(&(webrtc, payloader))?)))
                .collect::<HashMap<_, _>>();
            for report in reports.values() {
                gst::debug!(
                    cat,
                    "RTP feedback: fraction={} lost={} sequence={:?}",
                    report.loss,
                    report.packets_lost,
                    report.last_sequence
                );
            }
            let bitrate = encoder.property::<i32>("target-bitrate");
            let next = controller.sample(bitrate, reports, count);
            if next != bitrate {
                gst::info!(cat, "VP8 target bitrate {bitrate} → {next}");
                encoder.set_property("target-bitrate", next);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report(loss: f64, packets_lost: i64) -> Report {
        Report {
            loss,
            packets_lost,
            last_sequence: Some(1_000),
            round_trip: 0.1,
            jitter: 0.01,
        }
    }

    #[test]
    fn reads_gstreamer_120_receiver_report_with_signed_32_bit_loss() {
        gst::init().unwrap();
        let sent = gst::Structure::builder("outbound")
            .field("packets-sent", 125_u64)
            .build();
        let received = gst::Structure::builder("remote-inbound")
            .field("local-id", "rtp-outbound-stream-stats_42")
            .field("fraction-lost", 0.25_f64)
            .field("packets-lost", 21_i32)
            .build();
        let stats = gst::Structure::builder("stats")
            .field("rtp-outbound-stream-stats_42", sent)
            .field("receiver-report", received)
            .build();
        assert_eq!(feedback(&stats, 42).unwrap().packets_lost, 21);
        assert!(feedback(&stats, 43).is_none());
    }

    #[test]
    fn loss_in_any_video_peer_reduces_once_then_waits_for_group_recovery() {
        let mut c = Controller::default();
        let pair = |a, b| HashMap::from([("a".to_string(), a), ("b".to_string(), b)]);
        let bad = pair(report(0.15, 12), report(0.0, 0));
        assert_eq!(c.sample(256_000, bad.clone(), 2), 192_000);
        assert_eq!(c.sample(192_000, bad, 2), 192_000);
        for previous_loss in 12..14 {
            assert_eq!(
                c.sample(192_000, pair(report(0.0, previous_loss), report(0.0, 0)), 2),
                192_000
            );
        }
        assert_eq!(
            c.sample(192_000, pair(report(0.0, 14), report(0.0, 0)), 2),
            224_000
        );
        assert_eq!(c.sample(MIN, pair(report(0.2, 20), report(0.0, 0)), 2), MIN);
    }
}
