package com.yuanchat.desktop

import android.app.Activity
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.Executors
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

/** 只由 Rust 的主窗入口使用；没有前端 invoke handler 或可授予的插件命令权限。 */
@TauriPlugin
class LocalVaultPlugin(activity: Activity) : Plugin(activity) {
  private val worker = Executors.newSingleThreadExecutor()

  /** 包裹或解包主密钥，系统密钥操作不占用 Android UI 线程。 */
  @Command
  fun material(invoke: Invoke) {
    worker.execute {
      var master: ByteArray? = null
      try {
        val args = invoke.getArgs()
        val vault = args.getJSONObject("vault")
        val scope = vault.getString("serverScope")
        val user = vault.getString("userId")
        val id = vault.getString("vaultId")
        require(scope.matches(Regex("[0-9a-f]{64}")))
        require(id.matches(Regex("[0-9a-f]{32}")))
        require(user.isNotEmpty() && user.toByteArray(Charsets.UTF_8).size <= 1024)
        val aad = binding(scope, user, id)
        val alias = "com.yuanchat.local-vault.v1." +
          MessageDigest.getInstance("SHA-256").digest(aad).joinToString("") { "%02x".format(it) }
        val keystore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val wrapper = if (args.isNull("wrapper")) null else args.getJSONObject("wrapper")
        val allowCreate = args.getBoolean("allowCreate")
        var key = keystore.getKey(alias, null) as? SecretKey
        // 已完成初始化的封套不能靠再建 alias 修复，保留旧封套等待系统服务恢复。
        if (key == null && (wrapper != null || !allowCreate)) {
          resultError(invoke, "unavailable")
          return@execute
        }
        if (key == null) {
          require(!keystore.containsAlias(alias))
          val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
          generator.init(
            KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
              .setKeySize(256)
              .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
              .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
              .setRandomizedEncryptionRequired(true)
              .build(),
          )
          key = generator.generateKey()
        }
        val activeKey = key ?: throw IllegalStateException()
        val wrapped: JSONObject
        if (wrapper != null) {
          require(wrapper.getString("kind") == "native")
          require(wrapper.getString("provider") == "android-keystore")
          require(wrapper.getInt("format") == 1)
          val nonce = decode(wrapper.getString("nonce"), 12)
          val ciphertext = decode(wrapper.getString("ciphertext"), 48)
          master = unwrap(activeKey, aad, nonce, ciphertext)
          wrapped = wrapper
        } else {
          require(allowCreate)
          master = ByteArray(32).also { SecureRandom().nextBytes(it) }
          val cipher = Cipher.getInstance("AES/GCM/NoPadding")
          cipher.init(Cipher.ENCRYPT_MODE, activeKey)
          cipher.updateAAD(aad)
          val ciphertext = cipher.doFinal(master)
          val nonce = cipher.iv
          require(nonce.size == 12 && ciphertext.size == 48)
          val verified = unwrap(activeKey, aad, nonce, ciphertext)
          try {
            check(MessageDigest.isEqual(verified, master))
          } finally {
            verified.fill(0)
          }
          wrapped = JSONObject().apply {
            put("kind", "native")
            put("provider", "android-keystore")
            put("format", 1)
            put("nonce", Base64.encodeToString(nonce, Base64.NO_WRAP))
            put("ciphertext", Base64.encodeToString(ciphertext, Base64.NO_WRAP))
          }
        }
        val activeMaster = master
        require(activeMaster.size == 32)
        invoke.resolve(JSObject().apply {
          put("master", Base64.encodeToString(activeMaster, Base64.NO_WRAP))
          put("wrapper", wrapped)
        })
      } catch (_: AEADBadTagException) {
        resultError(invoke, "corrupt")
      } catch (_: IllegalArgumentException) {
        resultError(invoke, "corrupt")
      } catch (_: org.json.JSONException) {
        resultError(invoke, "corrupt")
      } catch (_: Exception) {
        // 系统锁定、条目失效和服务错误不泄漏底层异常或触发重新生成。
        resultError(invoke, "unavailable")
      } finally {
        master?.fill(0)
      }
    }
  }

  /** 长度前缀编码避免账号文本中的分隔符改变 AAD 的作用域。 */
  private fun binding(scope: String, user: String, id: String): ByteArray {
    val bytes = ByteArrayOutputStream()
    DataOutputStream(bytes).use { out ->
      for (part in listOf("yuanchat.local-vault", "1", "master", scope, user, id)) {
        val utf8 = part.toByteArray(Charsets.UTF_8)
        out.writeInt(utf8.size)
        out.write(utf8)
      }
    }
    return bytes.toByteArray()
  }

  /** 封套长度在 Base64 解码前后都验证，拒绝额外填充和宽松解码。 */
  private fun decode(value: String, size: Int): ByteArray {
    require(value.length == ((size + 2) / 3) * 4)
    val bytes = Base64.decode(value, Base64.NO_WRAP)
    require(bytes.size == size && Base64.encodeToString(bytes, Base64.NO_WRAP) == value)
    return bytes
  }

  /** 每次使用新的 Cipher 实例，认证通过且长度正确后才返回主密钥。 */
  private fun unwrap(key: SecretKey, aad: ByteArray, nonce: ByteArray, ciphertext: ByteArray): ByteArray {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, nonce))
    cipher.updateAAD(aad)
    val result = cipher.doFinal(ciphertext)
    if (result.size != 32) {
      result.fill(0)
      throw IllegalArgumentException()
    }
    return result
  }

  /** 仅回传固定类别；禁止把 Keystore 异常内容写入 IPC 或日志。 */
  private fun resultError(invoke: Invoke, code: String) {
    invoke.resolve(JSObject().apply { put("code", code) })
  }
}
