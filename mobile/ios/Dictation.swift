import AVFoundation
import Speech

final class Dictation {
    typealias Reply = ([String:Any]) -> Void
    private var token:String?
    private var reply:Reply?
    private var recognizer:SFSpeechRecognizer?
    private var request:SFSpeechAudioBufferRecognitionRequest?
    private var task:SFSpeechRecognitionTask?
    private var timer:Timer?
    private let engine=AVAudioEngine()
    private var tapped=false
    private var activated=false
    private var finishing=false

    func start(_ id:String, preview:@escaping(String)->Void, reply:@escaping Reply) {
        guard token == nil else {reply(["ok":false,"error":"BUSY"]);return}
        token=id
        self.reply=reply
        finishing=false
        SFSpeechRecognizer.requestAuthorization { [weak self] status in
            DispatchQueue.main.async {
                guard let owner=self, owner.token == id else {return}
                guard status == .authorized else {owner.fail("SPEECH_PERMISSION");return}
                AVAudioSession.sharedInstance().requestRecordPermission { [weak owner] granted in
                    DispatchQueue.main.async {
                        guard let owner=owner, owner.token == id else {return}
                        if granted {owner.listen(id,preview:preview)} else {owner.fail("SPEECH_PERMISSION")}
                    }
                }
            }
        }
    }
    private func listen(_ id:String,preview:@escaping(String)->Void) {
        guard let speech=SFSpeechRecognizer(locale:Locale.current), speech.isAvailable else {
            fail("SPEECH_UNAVAILABLE");return
        }
        recognizer=speech
        let audio=AVAudioSession.sharedInstance()
        do {
            try audio.setCategory(.record,mode:.measurement)
            try audio.setActive(true)
            activated=true
            let buffer=SFSpeechAudioBufferRecognitionRequest()
            if speech.supportsOnDeviceRecognition {buffer.requiresOnDeviceRecognition=true}
            buffer.shouldReportPartialResults=true
            request=buffer
            let input=engine.inputNode, format=engine.inputNode.outputFormat(forBus:0)
            guard format.sampleRate>0 && format.channelCount>0 else {fail("SPEECH_UNAVAILABLE");return}
            input.installTap(onBus:0,bufferSize:1024,format:format){ part,_ in buffer.append(part) }
            tapped=true
            engine.prepare()
            try engine.start()
            task=speech.recognitionTask(with:buffer){ [weak self] result,error in
                DispatchQueue.main.async {
                    guard let owner=self,owner.token == id else {return}
                    if let result=result {
                        let value=result.bestTranscription.formattedString
                        if result.isFinal {
                            if value.isEmpty {owner.fail("NO_SPEECH")}
                            else {owner.complete(["ok":true,"data":value])}
                            return
                        }
                        if !owner.finishing {preview(value)}
                    }
                    if error != nil {owner.fail("SPEECH_FAILURE")}
                }
            }
            timer=Timer.scheduledTimer(withTimeInterval:55,repeats:false){ [weak self] _ in
                self?.stop(id,cancel:false)
            }
            preview("")
        }catch {fail("SPEECH_FAILURE")}
    }
    func stop(_ id:String,cancel:Bool) {
        guard token == id else {return}
        if cancel {self.cancel();return}
        guard !finishing else {return}
        finishing=true
        stopAudio()
        timer?.invalidate()
        timer=Timer.scheduledTimer(withTimeInterval:10,repeats:false){ [weak self] _ in
            if self?.token == id {self?.fail("NO_SPEECH")}
        }
    }
    func cancel() {if token != nil {fail("CANCELLED")}}
    private func fail(_ reason:String){complete(["ok":false,"error":reason])}
    private func stopAudio(){
        if engine.isRunning {engine.stop()}
        if tapped {engine.inputNode.removeTap(onBus:0);tapped=false}
        request?.endAudio()
        request=nil
        if activated {
            try? AVAudioSession.sharedInstance().setActive(false,options:.notifyOthersOnDeactivation)
            activated=false
        }
    }
    private func complete(_ result:[String:Any]){
        let send=reply
        reply=nil;token=nil
        timer?.invalidate();timer=nil
        stopAudio()
        task?.cancel();task=nil;recognizer=nil
        send?(result)
    }
}
