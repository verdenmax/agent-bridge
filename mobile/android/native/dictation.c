// OfflineSpeech serializes these calls. Reuse immutable model weights only.
#include <jni.h>
#include <stdint.h>

typedef struct VoskModel VoskModel;
typedef struct VoskRecognizer VoskRecognizer;
extern VoskModel *vosk_model_new(const char *);
extern void vosk_model_free(VoskModel *);
extern VoskRecognizer *vosk_recognizer_new(VoskModel *, float);
extern int vosk_recognizer_accept_waveform_s(VoskRecognizer *, const short *, int);
extern const char *vosk_recognizer_partial_result(VoskRecognizer *);
extern const char *vosk_recognizer_result(VoskRecognizer *);
extern const char *vosk_recognizer_final_result(VoskRecognizer *);
extern void vosk_recognizer_free(VoskRecognizer *);
extern void vosk_set_log_level(int);

#define JNI(name) JNIEXPORT JNICALL Java_app_agentbridge_OfflineSpeech_##name

jlong JNI(loadModel)(JNIEnv *env, jclass cls, jstring directory) {
    const char *path = (*env)->GetStringUTFChars(env, directory, NULL);
    if (!path) return 0;
    vosk_set_log_level(-1);
    VoskModel *model = vosk_model_new(path);
    (*env)->ReleaseStringUTFChars(env, directory, path);
    return (jlong)(intptr_t)model;
}

void JNI(freeModel)(JNIEnv *env, jclass cls, jlong handle) {
    if (handle) vosk_model_free((VoskModel *)(intptr_t)handle);
}

jlong JNI(open)(JNIEnv *env, jclass cls, jlong handle) {
    VoskModel *model = (VoskModel *)(intptr_t)handle;
    return model ? (jlong)(intptr_t)vosk_recognizer_new(model, 16000) : 0;
}

jstring JNI(decode)(JNIEnv *env, jclass cls, jlong handle, jshortArray pcm, jint count) {
    VoskRecognizer *decoder = (VoskRecognizer *)(intptr_t)handle;
    if (!decoder) return NULL;
    const char *text;
    if (pcm == NULL) {
        text = vosk_recognizer_final_result(decoder);
    } else {
        if (count <= 0 || count > (*env)->GetArrayLength(env, pcm)) return NULL;
        jshort *data = (*env)->GetShortArrayElements(env, pcm, NULL);
        if (!data) return NULL;
        int state = vosk_recognizer_accept_waveform_s(decoder, data, count);
        (*env)->ReleaseShortArrayElements(env, pcm, data, JNI_ABORT);
        if (state < 0) return NULL;
        text = state ? vosk_recognizer_result(decoder) : vosk_recognizer_partial_result(decoder);
    }
    return text ? (*env)->NewStringUTF(env, text) : NULL;
}

void JNI(close)(JNIEnv *env, jclass cls, jlong handle) {
    if (handle) vosk_recognizer_free((VoskRecognizer *)(intptr_t)handle);
}
