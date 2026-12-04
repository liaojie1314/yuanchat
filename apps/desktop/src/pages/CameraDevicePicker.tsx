import { Camera } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, ConfirmDialog, Select } from "@yuanchat/ui";
import {
  listNativeCameras,
  readNativeCameraPreference,
  selectNativeCamera,
  type NativeCameraDevice,
} from "../nativeRtc";

/** Linux 视频通话的设备选择入口，打开时重新读取 GStreamer 设备。 */
export function CameraDevicePicker() {
  const { t } = useTranslation();
  const request = useRef(0);
  const [open, setOpen] = useState(false);
  const [devices, setDevices] = useState<NativeCameraDevice[] | null>(null);
  const [selected, setSelected] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const validSelection = devices?.some((camera) => camera.id === selected) ?? false;

  useEffect(
    () => () => {
      request.current += 1;
    },
    [],
  );

  async function openPicker() {
    const id = ++request.current;
    setSelected(readNativeCameraPreference() ?? "/dev/video0");
    setDevices(null);
    setFailed(false);
    setOpen(true);
    try {
      const found = await listNativeCameras();
      if (request.current === id) setDevices(found);
    } catch {
      if (request.current === id) setFailed(true);
    }
  }

  function closePicker() {
    if (saving) return;
    request.current += 1;
    setOpen(false);
  }

  async function saveCamera() {
    if (!validSelection || saving) return;
    const id = request.current;
    setSaving(true);
    setFailed(false);
    try {
      await selectNativeCamera(selected);
      if (request.current === id) setOpen(false);
    } catch {
      if (request.current === id) setFailed(true);
    } finally {
      if (request.current === id) setSaving(false);
    }
  }

  return (
    <>
      <Button
        variant="ghost"
        aria-label={t("call.cameraDevice")}
        className="min-h-[44px] min-w-[44px] rounded-full bg-white/15 px-0 text-white"
        onClick={() => void openPicker()}
      >
        <Camera size={20} />
      </Button>
      <ConfirmDialog
        open={open}
        title={t("call.cameraDevice")}
        confirmLabel={t("common.save")}
        confirmDisabled={!validSelection || saving}
        onCancel={closePicker}
        onConfirm={() => void saveCamera()}
      >
        {devices === null && !failed && <p role="status">{t("common.loading")}</p>}
        {devices?.length === 0 && <p role="status">{t("call.cameraNone")}</p>}
        {!!devices?.length && (
          <div className="mt-3">
            <Select
              label={t("call.cameraDevice")}
              value={selected}
              options={devices.map((camera) => ({ value: camera.id, label: camera.name }))}
              onChange={setSelected}
              placeholder={t("call.cameraUnavailable")}
              disabled={saving}
            />
          </div>
        )}
        {failed && (
          <p role="alert" className="mt-2 text-body-sm text-error">
            {t("call.cameraSelectionFailed")}
          </p>
        )}
      </ConfirmDialog>
    </>
  );
}
