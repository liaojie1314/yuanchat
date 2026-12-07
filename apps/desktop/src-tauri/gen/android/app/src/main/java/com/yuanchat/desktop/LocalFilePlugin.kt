package com.yuanchat.desktop

import android.app.Activity
import android.content.ContentResolver
import android.content.Intent
import android.os.Build
import android.provider.DocumentsContract
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * 本地文件打开插件：Rust 侧 `local_file.rs` 的 `open_local_file` 命令经
 * `run_mobile_plugin("openLocalFile", …)` 调到这里（与 tauri 自带 shell 插件
 * 的 Kotlin 侧同一条 PluginManager 通道，注册见 `local_file.rs::init`）。
 *
 * 为什么不沿用 shell 插件的 open：它只会 `Uri.parse(url)` 发 `file://`，
 * 而 Android 7 起跨应用传 `file://` 抛 `FileUriExposedException`，且应用私有
 * 目录的文件别的进程本来就读不了 —— 必须经 FileProvider 换成 `content://`
 * 并带 `FLAG_GRANT_READ_URI_PERMISSION`（Task 1 研究文档第 2 节）。
 *
 * 安装 APK（OTA 自动更新）也走这同一个方法：mime 固定
 * `application/vnd.android.package-archive`，系统 PackageInstaller 自会接手。
 */
@TauriPlugin
class LocalFilePlugin(private val activity: Activity) : Plugin(activity) {
  private val exporting = AtomicBoolean(false)

  /** 保留系统报告的 ABI 兼容顺序，包括系统支持的次选架构。 */
  @Command
  fun supportedAbis(invoke: Invoke) {
    invoke.resolveObject(Build.SUPPORTED_ABIS.toList())
  }

  /** 用户显式选择公共位置；系统创建新文件并处理同名冲突。 */
  @Command
  fun exportDownload(invoke: Invoke) {
    if (!exporting.compareAndSet(false, true)) {
      invoke.reject("an export is already active")
      return
    }
    try {
      val source = File(invoke.getArgs().getString("path"))
      val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", source)
      val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = activity.contentResolver.getType(uri) ?: "application/octet-stream"
        putExtra(Intent.EXTRA_TITLE, source.name)
      }
      startActivityForResult(invoke, intent, "exportDownloadResult")
    } catch (ex: Exception) {
      exporting.set(false)
      invoke.reject(ex.message ?: "could not open document picker")
    }
  }

  /** 选择器取消不写数据；流关闭后才报告导出完成。 */
  @ActivityCallback
  fun exportDownloadResult(invoke: Invoke, result: ActivityResult) {
    val uri = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || uri?.scheme != ContentResolver.SCHEME_CONTENT) {
      exporting.set(false)
      if (result.resultCode == Activity.RESULT_CANCELED) invoke.resolveObject(false)
      else invoke.reject("document picker did not return a destination")
      return
    }
    // 写入由 Android ContentResolver 流式完成，不经 WebView 或主线程。
    thread(name = "yuanchat-download-export") {
      val resolver = activity.contentResolver
      var failure: Exception? = null
      try {
        check(DocumentsContract.isDocumentUri(activity, uri)) { "invalid export destination" }
        File(invoke.getArgs().getString("path")).inputStream().use { input ->
          resolver.openOutputStream(uri, "w")?.use { output -> input.copyTo(output) }
            ?: error("could not open export destination")
        }
      } catch (ex: Exception) {
        failure = ex
        // SAF 创建的是新文档，尽力清掉本次失败的副本，始终保留私有源文件。
        runCatching {
          if (DocumentsContract.isDocumentUri(activity, uri)) DocumentsContract.deleteDocument(resolver, uri)
        }
      } finally {
        exporting.set(false)
      }
      if (failure == null) invoke.resolveObject(true)
      else invoke.reject(failure.message ?: "could not export file")
    }
  }

  /** 普通附件由 FileProvider 识别类型，APK 安装保留调用者指定的类型。 */
  @Command
  fun openLocalFile(invoke: Invoke) {
    try {
      val args = invoke.getArgs()
      val path = args.getString("path")
      val requestedMime = args.getString("mime", "*/*")
      if (path.isEmpty()) {
        invoke.reject("path is empty")
        return
      }
      // authority 与 AndroidManifest.xml 里 FileProvider 的声明保持一致；
      // 用 packageName 而不是写死包名，debug 构建的 .debug 后缀也能对上
      val uri =
        FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", File(path))
      // 通配类型会把图片交给文件管理器等无关接收者，无法直接预览。
      val mime = if (requestedMime == "*/*") {
        activity.contentResolver.getType(uri) ?: requestedMime
      } else requestedMime
      val intent =
        Intent(Intent.ACTION_VIEW).apply {
          setDataAndType(uri, mime)
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      activity.startActivity(intent)
      invoke.resolve()
    } catch (ex: Exception) {
      // getUriForFile 在路径不在 file_paths.xml 范围内时抛 IllegalArgumentException，
      // 没有能处理该 mime 的应用时 startActivity 抛 ActivityNotFoundException ——
      // 都如实回给前端，让 UI 报「打开失败」而不是静默无反应
      invoke.reject(ex.message ?: ex.toString())
    }
  }
}
