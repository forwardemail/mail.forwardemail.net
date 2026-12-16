package net.forwardemail.mailbackground

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * What a background run needs, kept in the app's private files and encrypted
 * with a key that never leaves the Android Keystore. It holds the accounts'
 * passwords, which the page otherwise keeps to itself: a run the system
 * starts has no page to ask.
 *
 * A file that cannot be read (the key was lost with a restored backup) reads
 * as nothing there. Background.settings then removes it, and the app hands
 * the accounts over again the next time it is opened.
 */
internal object Store {
  private const val KEY_ALIAS = "net.forwardemail.mail-background"
  private const val FOLDER = "mail-background"
  private const val IV_BYTES = 12

  /** The mode, the accounts and the app's settings folder, as one JSON text. */
  const val SETTINGS = "settings"
  /** What the engine keeps between runs. */
  const val STATE = "state"

  private fun file(context: Context, name: String) =
    File(File(context.filesDir, FOLDER), "$name.bin")

  private fun key(): SecretKey {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(
      KeyGenParameterSpec.Builder(
        KEY_ALIAS,
        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
      )
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build()
    )
    return generator.generateKey()
  }

  @Synchronized
  fun read(context: Context, name: String): String? {
    return try {
      val bytes = file(context, name).takeIf { it.isFile }?.readBytes() ?: return null
      if (bytes.size <= IV_BYTES) return null
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, IV_BYTES))
      String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES), Charsets.UTF_8)
    } catch (_: Exception) {
      null
    }
  }

  /** Whether it was stored. */
  @Synchronized
  fun write(context: Context, name: String, text: String): Boolean {
    return try {
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.ENCRYPT_MODE, key())
      val target = file(context, name)
      target.parentFile?.mkdirs()
      // Written beside it and moved into place, so a run that is cut off
      // leaves the old file whole.
      val draft = File(target.parentFile, "$name.tmp")
      draft.writeBytes(cipher.iv + cipher.doFinal(text.toByteArray(Charsets.UTF_8)))
      if (!draft.renameTo(target)) {
        draft.delete()
        false
      } else {
        true
      }
    } catch (_: Exception) {
      false
    }
  }

  /** True when there is such a file, readable or not. */
  @Synchronized
  fun has(context: Context, name: String): Boolean = file(context, name).isFile

  @Synchronized
  fun remove(context: Context, name: String) {
    try {
      file(context, name).delete()
    } catch (_: Exception) {
      // Nothing to remove.
    }
  }

  @Synchronized
  fun clear(context: Context) {
    try {
      File(context.filesDir, FOLDER).deleteRecursively()
    } catch (_: Exception) {
      // Nothing to remove.
    }
  }
}
