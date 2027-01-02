package com.filebin.drive

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.Settings
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

class FileBinNativeModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    private val executor = Executors.newSingleThreadExecutor()

    companion object {
        var nativeLoaded = false
        var loadError: String? = null

        init {
            try {
                System.loadLibrary("filebin_jni")
                nativeLoaded = true
            } catch (t: Throwable) {
                nativeLoaded = false
                loadError = t.message ?: t.javaClass.simpleName
            }
        }
    }

    override fun getName(): String = "FileBinNative"

    private fun resolveDriveDir(): String {
        val dir = File(reactContext.filesDir, "zeropool_drive")
        if (!dir.exists()) dir.mkdirs()
        return dir.absolutePath
    }

    private external fun nativeEstimateFolder(folderPath: String): String
    private external fun nativeAddFolder(driveDir: String, folderPath: String, universal: Boolean): String
    private external fun nativeAddBatch(driveDir: String, folderPath: String, namesText: String, universal: Boolean): String
    private external fun nativeGetStats(driveDir: String): String
    private external fun nativeListFiles(driveDir: String): String
    private external fun nativeReadBase64(driveDir: String, name: String): String
    private external fun nativeModifyBase64(driveDir: String, name: String, b64: String): String
    private external fun nativeDelete(driveDir: String, name: String): Boolean
    private external fun nativeGc(driveDir: String): Double

    @ReactMethod
    fun getStatusJson(promise: Promise) {
        val obj = JSONObject()
        obj.put("nativeLoaded", nativeLoaded)
        obj.put("loadError", loadError ?: JSONObject.NULL)
        val hasAllFiles = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            true
        }
        obj.put("hasStoragePermission", hasAllFiles)
        obj.put("rootStorage", Environment.getExternalStorageDirectory().absolutePath)
        promise.resolve(obj.toString())
    }

    @ReactMethod
    fun openStoragePermissionSettings(promise: Promise) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && !Environment.isExternalStorageManager()) {
                val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION)
                intent.data = Uri.parse("package:${reactContext.packageName}")
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                reactContext.startActivity(intent)
            }
            promise.resolve(true)
        } catch (e: Exception) {
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun listDirectoryJson(dirPath: String, promise: Promise) {
        executor.execute {
            try {
                val target = if (dirPath.isBlank()) Environment.getExternalStorageDirectory() else File(dirPath)
                val folders = JSONArray()
                val children = target.listFiles()?.filter { it.isDirectory && !it.name.startsWith(".") }?.sortedBy { it.name.lowercase() } ?: emptyList()
                for (child in children) {
                    val item = JSONObject()
                    item.put("name", child.name)
                    item.put("path", child.absolutePath)
                    folders.put(item)
                }
                val res = JSONObject()
                res.put("current", target.absolutePath)
                res.put("parent", target.parentFile?.absolutePath ?: "")
                res.put("folders", folders)
                promise.resolve(res.toString())
            } catch (e: Exception) {
                promise.reject("ERR_DIR", e)
            }
        }
    }

    @ReactMethod
    fun estimateFolderJson(folderPath: String, promise: Promise) {
        if (!nativeLoaded) { promise.reject("ERR_NATIVE", loadError ?: "Native library not loaded"); return }
        executor.execute {
            try { promise.resolve(nativeEstimateFolder(folderPath)) }
            catch (e: Exception) { promise.reject("ERR_ESTIMATE", e) }
        }
    }

    @ReactMethod
    fun addFolderJson(folderPath: String, universal: Boolean, promise: Promise) {
        if (!nativeLoaded) { promise.reject("ERR_NATIVE", loadError ?: "Native library not loaded"); return }
        executor.execute {
            try { promise.resolve(nativeAddFolder(resolveDriveDir(), folderPath, universal)) }
            catch (e: Exception) { promise.reject("ERR_ADD", e) }
        }
    }

    @ReactMethod
    fun addBatchJson(folderPath: String, namesText: String, universal: Boolean, promise: Promise) {
        if (!nativeLoaded) { promise.reject("ERR_NATIVE", loadError ?: "Native library not loaded"); return }
        executor.execute {
            try { promise.resolve(nativeAddBatch(resolveDriveDir(), folderPath, namesText, universal)) }
            catch (e: Exception) { promise.reject("ERR_ADD_BATCH", e) }
        }
    }

    @ReactMethod
    fun getStatsJson(promise: Promise) {
        if (!nativeLoaded) { promise.reject("ERR_NATIVE", loadError ?: "Native library not loaded"); return }
        executor.execute {
            try { promise.resolve(nativeGetStats(resolveDriveDir())) }
            catch (e: Exception) { promise.reject("ERR_STATS", e) }
        }
    }

    @ReactMethod
    fun listFilesJson(promise: Promise) {
        if (!nativeLoaded) { promise.reject("ERR_NATIVE", loadError ?: "Native library not loaded"); return }
        executor.execute {
            try { promise.resolve(nativeListFiles(resolveDriveDir())) }
            catch (e: Exception) { promise.reject("ERR_LIST", e) }
        }
    }

    @ReactMethod
    fun readFileBase64(name: String, promise: Promise) {
        if (!nativeLoaded) { promise.reject("ERR_NATIVE", loadError ?: "Native library not loaded"); return }
        executor.execute {
            try { promise.resolve(nativeReadBase64(resolveDriveDir(), name)) }
            catch (e: Exception) { promise.reject("ERR_READ", e) }
        }
    }

    @ReactMethod
    fun modifyFileBase64(name: String, base64Data: String, promise: Promise) {
        if (!nativeLoaded) { promise.reject("ERR_NATIVE", loadError ?: "Native library not loaded"); return }
        executor.execute {
            try { promise.resolve(nativeModifyBase64(resolveDriveDir(), name, base64Data)) }
            catch (e: Exception) { promise.reject("ERR_MODIFY", e) }
        }
    }

    @ReactMethod
    fun deleteFile(name: String, promise: Promise) {
        if (!nativeLoaded) { promise.reject("ERR_NATIVE", loadError ?: "Native library not loaded"); return }
        executor.execute {
            try { promise.resolve(nativeDelete(resolveDriveDir(), name)) }
            catch (e: Exception) { promise.reject("ERR_DELETE", e) }
        }
    }

    @ReactMethod
    fun runGc(promise: Promise) {
        if (!nativeLoaded) { promise.reject("ERR_NATIVE", loadError ?: "Native library not loaded"); return }
        executor.execute {
            try { promise.resolve(nativeGc(resolveDriveDir())) }
            catch (e: Exception) { promise.reject("ERR_GC", e) }
        }
    }
}
