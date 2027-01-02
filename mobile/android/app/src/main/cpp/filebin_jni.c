#include <jni.h>
#include <stdbool.h>
#include <stddef.h>

extern char* filebin_estimate_folder_json(const char* folder_path);
extern char* filebin_drive_add_folder(const char* drive_dir, const char* folder_path, bool universal);
extern char* filebin_drive_add_batch(const char* drive_dir, const char* folder_path, const char* names_newline_sep, bool universal);
extern char* filebin_drive_stats_json(const char* drive_dir);
extern char* filebin_drive_list_json(const char* drive_dir);
extern char* filebin_drive_read_base64(const char* drive_dir, const char* name);
extern char* filebin_drive_modify_base64(const char* drive_dir, const char* name, const char* base64_data);
extern bool filebin_drive_delete(const char* drive_dir, const char* name);
extern size_t filebin_drive_gc(const char* drive_dir);
extern void filebin_free_str(char* ptr);

static jstring take_rust_str(JNIEnv* env, char* ptr) {
    if (!ptr) return (*env)->NewStringUTF(env, "");
    jstring out = (*env)->NewStringUTF(env, ptr);
    filebin_free_str(ptr);
    return out;
}

JNIEXPORT jstring JNICALL
Java_com_filebin_drive_FileBinNativeModule_nativeEstimateFolder(JNIEnv* env, jobject thiz, jstring folderPath) {
    const char* f = (*env)->GetStringUTFChars(env, folderPath, NULL);
    char* res = filebin_estimate_folder_json(f);
    (*env)->ReleaseStringUTFChars(env, folderPath, f);
    return take_rust_str(env, res);
}

JNIEXPORT jstring JNICALL
Java_com_filebin_drive_FileBinNativeModule_nativeAddFolder(JNIEnv* env, jobject thiz, jstring driveDir, jstring folderPath, jboolean universal) {
    const char* d = (*env)->GetStringUTFChars(env, driveDir, NULL);
    const char* f = (*env)->GetStringUTFChars(env, folderPath, NULL);
    char* res = filebin_drive_add_folder(d, f, universal == JNI_TRUE);
    (*env)->ReleaseStringUTFChars(env, driveDir, d);
    (*env)->ReleaseStringUTFChars(env, folderPath, f);
    return take_rust_str(env, res);
}

JNIEXPORT jstring JNICALL
Java_com_filebin_drive_FileBinNativeModule_nativeAddBatch(JNIEnv* env, jobject thiz, jstring driveDir, jstring folderPath, jstring namesText, jboolean universal) {
    const char* d = (*env)->GetStringUTFChars(env, driveDir, NULL);
    const char* f = (*env)->GetStringUTFChars(env, folderPath, NULL);
    const char* n = (*env)->GetStringUTFChars(env, namesText, NULL);
    char* res = filebin_drive_add_batch(d, f, n, universal == JNI_TRUE);
    (*env)->ReleaseStringUTFChars(env, driveDir, d);
    (*env)->ReleaseStringUTFChars(env, folderPath, f);
    (*env)->ReleaseStringUTFChars(env, namesText, n);
    return take_rust_str(env, res);
}

JNIEXPORT jstring JNICALL
Java_com_filebin_drive_FileBinNativeModule_nativeGetStats(JNIEnv* env, jobject thiz, jstring driveDir) {
    const char* d = (*env)->GetStringUTFChars(env, driveDir, NULL);
    char* res = filebin_drive_stats_json(d);
    (*env)->ReleaseStringUTFChars(env, driveDir, d);
    return take_rust_str(env, res);
}

JNIEXPORT jstring JNICALL
Java_com_filebin_drive_FileBinNativeModule_nativeListFiles(JNIEnv* env, jobject thiz, jstring driveDir) {
    const char* d = (*env)->GetStringUTFChars(env, driveDir, NULL);
    char* res = filebin_drive_list_json(d);
    (*env)->ReleaseStringUTFChars(env, driveDir, d);
    return take_rust_str(env, res);
}

JNIEXPORT jstring JNICALL
Java_com_filebin_drive_FileBinNativeModule_nativeReadBase64(JNIEnv* env, jobject thiz, jstring driveDir, jstring name) {
    const char* d = (*env)->GetStringUTFChars(env, driveDir, NULL);
    const char* n = (*env)->GetStringUTFChars(env, name, NULL);
    char* res = filebin_drive_read_base64(d, n);
    (*env)->ReleaseStringUTFChars(env, driveDir, d);
    (*env)->ReleaseStringUTFChars(env, name, n);
    return take_rust_str(env, res);
}

JNIEXPORT jstring JNICALL
Java_com_filebin_drive_FileBinNativeModule_nativeModifyBase64(JNIEnv* env, jobject thiz, jstring driveDir, jstring name, jstring b64) {
    const char* d = (*env)->GetStringUTFChars(env, driveDir, NULL);
    const char* n = (*env)->GetStringUTFChars(env, name, NULL);
    const char* b = (*env)->GetStringUTFChars(env, b64, NULL);
    char* res = filebin_drive_modify_base64(d, n, b);
    (*env)->ReleaseStringUTFChars(env, driveDir, d);
    (*env)->ReleaseStringUTFChars(env, name, n);
    (*env)->ReleaseStringUTFChars(env, b64, b);
    return take_rust_str(env, res);
}

JNIEXPORT jboolean JNICALL
Java_com_filebin_drive_FileBinNativeModule_nativeDelete(JNIEnv* env, jobject thiz, jstring driveDir, jstring name) {
    const char* d = (*env)->GetStringUTFChars(env, driveDir, NULL);
    const char* n = (*env)->GetStringUTFChars(env, name, NULL);
    bool ok = filebin_drive_delete(d, n);
    (*env)->ReleaseStringUTFChars(env, driveDir, d);
    (*env)->ReleaseStringUTFChars(env, name, n);
    return ok ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jdouble JNICALL
Java_com_filebin_drive_FileBinNativeModule_nativeGc(JNIEnv* env, jobject thiz, jstring driveDir) {
    const char* d = (*env)->GetStringUTFChars(env, driveDir, NULL);
    size_t freed = filebin_drive_gc(d);
    (*env)->ReleaseStringUTFChars(env, driveDir, d);
    return (jdouble)freed;
}
