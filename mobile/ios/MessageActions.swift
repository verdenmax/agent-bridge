//! Guide: docs/components/clients.md
import UIKit
import AVFoundation
import CoreText

/// A device-local request contains the selected string, never a conversation or a path.
final class MessageActions: NSObject, AVSpeechSynthesizerDelegate {
    // Dictation configures the shared session for recording only. Let iOS
    // own playback and interruptions independently after the mic is released.
    private let speaker:AVSpeechSynthesizer = {
        let synth=AVSpeechSynthesizer()
        synth.usesApplicationAudioSession=false
        return synth
    }()
    private var current:AVSpeechUtterance?
    private var key:String?
    private var finished:((String,Bool)->Void)?
    private var exportID:(request:Int,generation:UUID)?
    private let worker=DispatchQueue(label:"app.agentbridge.message-export",qos:.userInitiated)

    func read(_ text:String, token:String, end:@escaping(String,Bool)->Void) {
        stop()
        let phrase=AVSpeechUtterance(string:text)
        if text.range(of:"[一-龥]",options:.regularExpression) != nil {
            phrase.voice=AVSpeechSynthesisVoice(language:"zh-CN")
        }
        key=token
        current=phrase
        finished=end
        speaker.delegate=self
        speaker.speak(phrase)
    }
    func stop(_ token:String?=nil) {
        guard token==nil || token==key else {return}
        current=nil
        key=nil
        finished=nil
        speaker.stopSpeaking(at:.immediate)
    }
    func background() {
        stop()
        exportID=nil
    }
    private func complete(_ phrase:AVSpeechUtterance) {
        DispatchQueue.main.async { [weak self] in
            guard let owner=self,owner.current === phrase,let token=owner.key else {return}
            let callback=owner.finished
            owner.key=nil
            owner.current=nil
            owner.finished=nil
            callback?(token,false)
        }
    }
    func speechSynthesizer(_ synthesizer:AVSpeechSynthesizer,didFinish utterance:AVSpeechUtterance){complete(utterance)}
    func speechSynthesizer(_ synthesizer:AVSpeechSynthesizer,didCancel utterance:AVSpeechUtterance){complete(utterance)}

    enum ExportError:String,Error {
        case image="IMAGE_TOO_LONG"
        case document="DOCUMENT_TOO_LONG"
        case invalid="BAD_INPUT"
    }
    private static func body(_ text:String,_ size:CGFloat)->NSAttributedString {
        let style=NSMutableParagraphStyle()
        style.lineSpacing=size*0.3
        style.lineBreakMode = .byWordWrapping
        return NSAttributedString(string:text,attributes:[.font:UIFont.systemFont(ofSize:size),
            .foregroundColor:UIColor.black,.paragraphStyle:style])
    }
    static func image(_ text:String)throws->UIImage {
        let value=body(text,30)
        let options:NSStringDrawingOptions=[.usesLineFragmentOrigin,.usesFontLeading]
        let height=ceil(value.boundingRect(with:CGSize(width:984,height:CGFloat.greatestFiniteMagnitude),
                                          options:options,context:nil).height)
        guard height<=7800 else {throw ExportError.image}
        let size=CGSize(width:1080,height:height+96)
        let format=UIGraphicsImageRendererFormat()
        format.scale=1
        format.opaque=true
        return UIGraphicsImageRenderer(size:size,format:format).image { context in
            UIColor.white.setFill()
            context.fill(CGRect(origin:.zero,size:size))
            value.draw(with:CGRect(x:48,y:48,width:984,height:height),options:options,context:nil)
        }
    }
    static func pdf(_ text:String)throws->URL {
        let value=body(text,14)
        let frames=CTFramesetterCreateWithAttributedString(value as CFAttributedString)
        let page=CGRect(x:0,y:0,width:595,height:842)
        let path=CGPath(rect:page.insetBy(dx:36,dy:36),transform:nil)
        var start=0
        let data=UIGraphicsPDFRenderer(bounds:page).pdfData { renderer in
            for _ in 0..<250 {
                let frame=CTFramesetterCreateFrame(frames,CFRangeMake(start,0),path,nil)
                let count=CTFrameGetVisibleStringRange(frame).length
                if count==0 {break}
                renderer.beginPage()
                let ctx=renderer.cgContext
                ctx.textMatrix = .identity
                ctx.translateBy(x:0,y:page.height)
                ctx.scaleBy(x:1,y:-1)
                CTFrameDraw(frame,ctx)
                start+=count
                if start>=value.length {break}
            }
        }
        guard start==value.length else {throw ExportError.document}
        let file=FileManager.default.temporaryDirectory.appendingPathComponent("Message-"+UUID().uuidString+".pdf")
        try data.write(to:file,options:[.atomic,.completeFileProtection])
        return file
    }
    func cancelShare(_ request:Int) {
        if exportID?.request==request {exportID=nil}
    }
    func share(_ text:String,format:String,request:Int,on presenter:UIViewController,reply:@escaping([String:Any])->Void) {
        guard exportID==nil else {reply(["ok":false,"error":"BUSY"]);return}
        let id=UUID()
        exportID=(request,id)
        worker.async { [weak self,weak presenter] in
            let result=Result<Any,Error> {
                switch format {
                case "text": return text
                case "image": return try MessageActions.image(text)
                case "pdf": return try MessageActions.pdf(text)
                default: throw ExportError.invalid
                }
            }
            DispatchQueue.main.async {
                let file=(try? result.get()) as? URL
                let cleanup={if let url=file {try? FileManager.default.removeItem(at:url)}}
                guard let owner=self,owner.exportID?.generation==id else {
                    cleanup();reply(["ok":false,"error":"CANCELLED"]);return
                }
                owner.exportID=nil
                guard UIApplication.shared.applicationState == .active else {
                    cleanup();reply(["ok":false,"error":"CANCELLED"]);return
                }
                guard let host=presenter,host.viewIfLoaded?.window != nil,host.presentedViewController==nil else {
                    cleanup();reply(["ok":false,"error":"SHARE_FAILED"]);return
                }
                do {
                    let panel=UIActivityViewController(activityItems:[try result.get()],applicationActivities:nil)
                    if let pop=panel.popoverPresentationController {
                        pop.sourceView=host.view
                        pop.sourceRect=CGRect(x:host.view.bounds.midX,y:host.view.bounds.midY,width:1,height:1)
                        pop.permittedArrowDirections=[]
                    }
                    panel.completionWithItemsHandler={_,_,_,_ in cleanup()}
                    host.present(panel,animated:true)
                    reply(["ok":true,"data":true])
                }catch{
                    reply(["ok":false,"error":(error as? ExportError)?.rawValue ?? "SHARE_FAILED"])
                }
            }
        }
    }
}
