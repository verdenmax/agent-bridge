import UIKit
import WebKit
import AVFoundation
import Speech
import Security
import CryptoKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey:Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = Console()
        window.makeKeyAndVisible()
        self.window = window
        return true
    }
}

private enum Device {
    // A device-local identity, never returned to JavaScript.
    static let key = secret("iroh")
    static func secret(_ account:String) -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "app.agentbridge",
            kSecAttrAccount as String: account
        ]
        var read = query
        read[kSecReturnData as String] = true
        var value: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &value)
        if status == errSecSuccess {
            guard let data = value as? Data, data.count == 32 else { return nil }
            return data
        }
        guard status == errSecItemNotFound else { return nil }
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, 32, &bytes) == errSecSuccess else { return nil }
        var create = query
        create[kSecValueData as String] = Data(bytes)
        create[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard SecItemAdd(create as CFDictionary, nil) == errSecSuccess else { return nil }
        return Data(bytes)
    }

    static func rpc(_ request: String) -> [String:Any] {
        let failed: [String:Any] = ["ok":false, "error":"OFFLINE"]
        guard let key = key, key.count == 32 else { return failed }
        return key.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) -> [String:Any] in
            request.withCString { input -> [String:Any] in
                guard let p = ab_call(bytes.bindMemory(to: UInt8.self).baseAddress, input) else {return failed}
                defer { ab_free(p) }
                guard let text = String(validatingUTF8:p),
                      let value = try? JSONSerialization.jsonObject(with:Data(text.utf8)) as? [String:Any]
                else {return failed}
                return value
            }
        }
    }
}

// Independent of the transport key and of WKWebView's ephemeral site data.
enum HistoryCache {
    static let queue=DispatchQueue(label:"app.agentbridge.history")
    private static let limit=300*1024, slots=1024, indexBlocks=128
    static func perform(_ request:[String:Any]) throws -> Any {
        let files=FileManager.default
        guard let peer=request["peer"] as? String, peer.utf8.count==64,
              peer.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              let op=request["op"] as? String else {throw URLError(.badURL)}
        let copies=request["action"] as? String == "fileCache"
        let prefix=(copies ? "files-1-" : "history-1-")+peer
        var folder=try files.url(for:.applicationSupportDirectory,in:.userDomainMask,
                                 appropriateFor:nil,create:true).appendingPathComponent(prefix)
        if op=="clear" {
            if files.fileExists(atPath:folder.path) {try files.removeItem(at:folder)}
            return true
        }
        if copies && op=="prune" {
            guard let keep=request["keep"] as? [String] else {throw URLError(.badURL)}
            if !files.fileExists(atPath:folder.path) {return true}
            let tokens=Set(keep)
            for part in try files.contentsOfDirectory(at:folder,includingPropertiesForKeys:nil) {
                let name=part.lastPathComponent
                if name != "-1" && !tokens.contains(String(name.prefix(32))) {try files.removeItem(at:part)}
            }
            return true
        }
        guard let slot=request["slot"] as? Int, slot >= (copies ? -1 : -1 - indexBlocks),
              slot < (copies ? 342 : slots) else {throw URLError(.badURL)}
        let binary=copies && slot>=0
        var name=String(slot)
        if binary {
            guard let token=request["token"] as? String, token.utf8.count==32,
                  token.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
            else {throw URLError(.badURL)}
            name=token+"-"+name
        }
        let url=folder.appendingPathComponent(name)
        if op=="read" && !files.fileExists(atPath:url.path){return NSNull()}
        guard let bytes=Device.secret("history-v1") else {throw URLError(.cannotCreateFile)}
        let key=SymmetricKey(data:bytes), label=Data((prefix+"-"+name).utf8)
        if op=="read" {
            let sealed=try Data(contentsOf:url)
            guard sealed.count<=limit+28 else {throw URLError(.dataLengthExceedsMaximum)}
            let box=try AES.GCM.SealedBox(combined:sealed)
            let plain=try AES.GCM.open(box,using:key,authenticating:label)
            return binary ? plain.base64EncodedString() : String(decoding:plain,as:UTF8.self)
        }
        guard op=="write",let value=request["data"] as? String,
              let plain=(binary ? Data(base64Encoded:value) : value.data(using:.utf8)),
              plain.count <= (binary ? 192*1024 : limit),
              let data=try AES.GCM.seal(plain,using:key,authenticating:label).combined
        else {throw URLError(.cannotCreateFile)}
        try files.createDirectory(at:folder,withIntermediateDirectories:true)
        var flags=URLResourceValues()
        flags.isExcludedFromBackup=true
        try folder.setResourceValues(flags)
        try data.write(to:url,options:[.atomic,.completeFileProtection])
        return true
    }
}

// Legacy single-computer targets and current directories share the same
// active peer check. Route edits must never switch the selected computer.
enum ComputerBook {
    static let compactFilesKey="compactFiles"
    static let fileDisplayKey="fileDisplay"
    static func fileMode(_ store:UserDefaults) -> String {
        if let mode=store.string(forKey:fileDisplayKey) {return mode}
        return store.bool(forKey:compactFilesKey) ? "compact" : "large"
    }
    static let quotaDisplayKey="quotaDisplay"
    private static func peer(_ target:[String:Any]) -> String? {
        guard let to=target["to"] as? [String:Any],let id=to["id"] as? String,!id.isEmpty else {return nil}
        return id
    }
    private static func active(_ book:[String:Any]) -> String? {
        if book["entries"] == nil {return peer(book)}
        guard let id=book["active"] as? String, let entries=book["entries"] as? [[String:Any]] else {return nil}
        var selected:String?
        for entry in entries {
            guard let target=entry["target"] as? [String:Any], let key=peer(target) else {return nil}
            if id==key {selected=key}
        }
        return selected
    }
    static func perform(_ action:String, _ request:[String:Any], store:UserDefaults) -> [String:Any] {
        let routeOnly=request["routeOnly"] as? Bool == true
        var previous:String?
        if action=="load" || (action=="save" && routeOnly) {
            if let object=store.object(forKey:"target") {
                guard let saved=object as? Data,
                      let book=try? JSONSerialization.jsonObject(with:saved) as? [String:Any],
                      let id=active(book) else {return ["ok":false,"error":"DEVICE_STORAGE"]}
                if action=="load" {return ["ok":true,"data":book]}
                previous=id
            } else if action=="load" {return ["ok":true,"data":NSNull()]}
        }
        switch action {
        case "quotaDisplay":
            guard let value=request["value"] as? String,value.utf8.count<=512 else {return ["ok":false,"error":"BAD_INPUT"]}
            store.set(value,forKey:quotaDisplayKey)
        case "fileDisplay":
            guard let mode=request["mode"] as? String,["large","compact","inline"].contains(mode)
                else {return ["ok":false,"error":"BAD_INPUT"]}
            store.set(mode,forKey:fileDisplayKey)
        case "takeTour":
            let first = !store.bool(forKey:"offeredTour")
            if first {store.set(true,forKey:"offeredTour")}
            return ["ok":true,"data":first]
        case "save":
            guard let target=request["target"] as? [String:Any], let id=active(target),
                  let saved=try? JSONSerialization.data(withJSONObject:target)
            else {return ["ok":false,"error":"BAD_TICKET"]}
            if routeOnly && previous != id {return ["ok":false,"error":"STALE_BINDING"]}
            store.set(saved,forKey:"target")
        case "forget":
            store.removeObject(forKey:"target")
        default:
            return ["ok":false,"error":"UNSUPPORTED"]
        }
        return ["ok":true,"data":true]
    }
}

// A close or late chunk from one viewer cannot discard another transfer.
struct DocumentTransfer {
    private var token:String?
    private var filename=""
    private(set) var clipboard=false
    private(set) var sharing=false
    private(set) var bytes=Data()
    mutating func cancel(_ request:[String:Any]) {
        if let key=request["token"] as? String,key==token {self=DocumentTransfer()}
    }
    mutating func background() {
        if clipboard || sharing {self=DocumentTransfer()}
    }
    mutating func append(_ request:[String:Any]) -> (name:String, finish:Bool)? {
        let copy=request["action"] as? String == "copyImagePart"
        let share=request["action"] as? String == "shareFilePart"
        guard let key=request["token"] as? String,!key.isEmpty,
              let offset=request["offset"] as? Int,
              let name=request["name"] as? String, !name.isEmpty, name != ".", name != "..",
              name.utf8.count<=255, !name.contains("/"), !name.contains("\\"), !name.contains("\0"),
              let encoded=request["data"] as? String, let data=Data(base64Encoded:encoded), data.count<=32768,
              let finish=request["finish"] as? Bool,
              offset==0 ? key != token : key==token && sharing==share && clipboard==copy && filename.utf8.elementsEqual(name.utf8) && offset==bytes.count,
              offset<=64*1024*1024-data.count else {
            cancel(request)
            return nil
        }
        if offset==0 {bytes=Data();token=key;filename=name;clipboard=copy;sharing=share}
        bytes.append(data)
        return (name,finish)
    }
}

// Disconnect cancels work already in Rust. Retire this queue first so that
// a delayed worker cannot start a new dial for the previous page or computer.
final class PendingRPCs {
    private let lock=NSLock()
    private var active=true

    func cancel() {
        lock.lock()
        active=false
        lock.unlock()
    }
    func perform(before deadline:DispatchTime, _ send:()->[String:Any]) -> [String:Any] {
        lock.lock()
        let current=active
        lock.unlock()
        guard current, DispatchTime.now()<deadline else {return ["ok":false,"error":"OFFLINE"]}
        return send()
    }
}

final class Console: UIViewController, WKNavigationDelegate, WKScriptMessageHandler, UIDocumentPickerDelegate {
    private var web: WKWebView!
    let sheetInset = UIView()
    private var pageLost = false
    private var pendingRPCs=PendingRPCs()
    private let speech = Dictation()
    private let messages = MessageActions()
    private let page = Bundle.main.url(forResource:"index", withExtension:"html", subdirectory:"ui")!
    private var transfer=DocumentTransfer()
    private var exportCall:Int?
    private var exportFolder:URL?

    private func savePart(_ id:Int, _ request:[String:Any]) {
        guard exportCall==nil else {deliver(id,["ok":false,"error":"BUSY"]);return}
        if ["copyImagePart","shareFilePart"].contains(request["action"] as? String ?? ""),
           UIApplication.shared.applicationState != .active || (transfer.bytes.isEmpty && (request["offset"] as? Int ?? 0)>0) {
            transfer.cancel(request)
            deliver(id,["ok":false,"error":"CANCELLED"]);return
        }
        guard let part=transfer.append(request) else {deliver(id,["ok":false,"error":"SAVE_FAILED"]);return}
        guard part.finish else {deliver(id,["ok":true,"data":true]);return}
        guard presentedViewController==nil,viewIfLoaded?.window != nil else {
            transfer.cancel(request)
            deliver(id,["ok":false,"error":"BUSY"]);return
        }
        if transfer.clipboard {
            let bytes=transfer.bytes
            transfer=DocumentTransfer()
            guard bytes.starts(with:[137,80,78,71,13,10,26,10]), UIImage(data:bytes) != nil else {
                deliver(id,["ok":false,"error":"COPY_FAILED"]);return
            }
            UIPasteboard.general.setData(bytes,forPasteboardType:"public.png")
            deliver(id,["ok":true,"data":true]);return
        }
        let dir=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString,isDirectory:true)
        exportFolder=dir
        exportCall=id
        do {
            try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:false)
            let url=dir.appendingPathComponent(part.name,isDirectory:false)
            try transfer.bytes.write(to:url,options:.completeFileProtection)
            let sharing=transfer.sharing
            transfer=DocumentTransfer()
            if sharing {
                let panel=UIActivityViewController(activityItems:[url],applicationActivities:nil)
                if let pop=panel.popoverPresentationController {
                    pop.sourceView=view
                    pop.sourceRect=CGRect(x:view.bounds.midX,y:view.bounds.midY,width:1,height:1)
                }
                panel.completionWithItemsHandler={ [weak self] _,done,_,error in
                    guard let self=self,self.exportCall==id else {return}
                    self.finishSave(error != nil ? "SHARE_FAILED" : (done ? nil : "CANCELLED"))
                }
                present(panel,animated:true)
                return
            }
            let picker=UIDocumentPickerViewController(forExporting:[url],asCopy:true)
            picker.delegate=self
            present(picker,animated:true)
        } catch {finishSave("SAVE_FAILED")}
    }
    private func finishSave(_ error:String?=nil) {
        guard let id=exportCall else {return}
        if let dir=exportFolder {try? FileManager.default.removeItem(at:dir)}
        exportCall=nil;exportFolder=nil;transfer=DocumentTransfer()
        if let error=error {deliver(id,["ok":false,"error":error])}
        else {deliver(id,["ok":true,"data":true])}
    }
    func documentPickerWasCancelled(_ controller:UIDocumentPickerViewController){finishSave("CANCELLED")}
    func documentPicker(_ controller:UIDocumentPickerViewController,didPickDocumentsAt urls:[URL]){
        finishSave(urls.isEmpty ? "CANCELLED" : nil)
    }

    override var prefersStatusBarHidden: Bool { false }
    override func viewDidLoad() {
        super.viewDidLoad()
        NotificationCenter.default.addObserver(self, selector:#selector(background), name:UIApplication.didEnterBackgroundNotification, object:nil)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        // Seed display preferences before a quota or preview can be requested.
        // Only interpolate base64, never executable text from preferences.
        if let value=UserDefaults.standard.string(forKey:ComputerBook.quotaDisplayKey),value.utf8.count<=512 {
            let encoded=Data(value.utf8).base64EncodedString()
            config.userContentController.addUserScript(WKUserScript(source:"window.bridgeQuotaDisplay=atob('\(encoded)')",
                injectionTime:.atDocumentStart,forMainFrameOnly:true))
        }
        let mode=ComputerBook.fileMode(.standard)
        if mode=="compact" || mode=="inline" {
            config.userContentController.addUserScript(WKUserScript(source:"window.bridgeFileMode='\(mode)'",
                injectionTime:.atDocumentStart,forMainFrameOnly:true))
        }
        config.userContentController.add(self, name:"bridge")
        config.userContentController.add(self, name:"sheetVisible")
        web = WKWebView(frame:.zero, configuration:config)
        web.navigationDelegate = self
        web.scrollView.contentInsetAdjustmentBehavior = .never
        // Keep the document and every dialog inside the system safe area.
        // Extend the page canvas behind both system bars, never its controls.
        let canvas=UIColor { traits in
            traits.userInterfaceStyle == .dark ? UIColor(white:16.0/255,alpha:1) : .white
        }
        view.backgroundColor = canvas
        web.isOpaque = false
        web.backgroundColor = canvas
        web.scrollView.backgroundColor = canvas
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)
        let safe = view.safeAreaLayoutGuide
        // Paint below the safe area without extending the document or
        // changing hit targets when a sheet opens over another sheet.
        sheetInset.backgroundColor = UIColor { traits in
            traits.userInterfaceStyle == .dark ? UIColor(white:48.0/255,alpha:1) : .white
        }
        sheetInset.isUserInteractionEnabled = false
        sheetInset.isHidden = true
        sheetInset.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(sheetInset)
        NSLayoutConstraint.activate([
            sheetInset.topAnchor.constraint(equalTo:safe.bottomAnchor),
            sheetInset.bottomAnchor.constraint(equalTo:view.bottomAnchor),
            sheetInset.leadingAnchor.constraint(equalTo:view.leadingAnchor),
            sheetInset.trailingAnchor.constraint(equalTo:view.trailingAnchor),
            web.topAnchor.constraint(equalTo:safe.topAnchor),
            web.bottomAnchor.constraint(equalTo:safe.bottomAnchor),
            web.leadingAnchor.constraint(equalTo:safe.leadingAnchor),
            web.trailingAnchor.constraint(equalTo:safe.trailingAnchor)
        ])
        web.loadFileURL(page, allowingReadAccessTo:page.deletingLastPathComponent())
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.targetFrame?.isMainFrame == true && action.request.url == page ? .allow : .cancel)
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard webView === web, !pageLost else {return}
        pageLost = true
        pendingRPCs.cancel()
        transfer=DocumentTransfer()
        webView.configuration.userContentController.removeScriptMessageHandler(forName:"bridge")
        webView.configuration.userContentController.removeScriptMessageHandler(forName:"sheetVisible")
        sheetInset.removeFromSuperview()
        background()
        if presentedViewController is Scanner {dismiss(animated:false)}
        webView.removeFromSuperview()
        // Replacing the root also isolates callbacks from the old request sequence.
        let retry = UIButton(type:.system)
        retry.setTitle("重新打开",for:.normal)
        retry.titleLabel?.font = .preferredFont(forTextStyle:.headline)
        retry.titleLabel?.adjustsFontForContentSizeCategory=true
        retry.addTarget(self,action:#selector(reopen),for:.touchUpInside)
        let message = UITextView()
        message.isEditable=false
        message.text="页面进程已停止。未发送的草稿可能丢失，重新打开后请先核对最近的操作。"
        message.font = .preferredFont(forTextStyle:.body)
        message.adjustsFontForContentSizeCategory=true
        let panel=UIStackView(arrangedSubviews:[message,retry])
        panel.axis = .vertical
        panel.translatesAutoresizingMaskIntoConstraints=false
        view.addSubview(panel)
        let safe=view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            panel.topAnchor.constraint(equalTo:safe.topAnchor,constant:24),
            panel.bottomAnchor.constraint(equalTo:safe.bottomAnchor,constant:-24),
            panel.leadingAnchor.constraint(equalTo:safe.leadingAnchor,constant:24),
            panel.trailingAnchor.constraint(equalTo:safe.trailingAnchor,constant:-24),
            retry.heightAnchor.constraint(greaterThanOrEqualToConstant:48)
        ])
    }
    @objc private func reopen() {view.window?.rootViewController = Console()}
    @objc private func background() {
        transfer.background()
        speech.cancel();messages.background()
    }
    private func deliver(_ id:Int, _ result:[String:Any]) {
        guard !pageLost else {return}
        web.callAsyncJavaScript("window.bridgeResult(id, result)", arguments:["id":id,"result":result],
                                in:nil, in:.page, completionHandler:nil)
    }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard !pageLost, message.frameInfo.isMainFrame, web.url == page else {return}
        if message.name == "sheetVisible" {
            if let visible = message.body as? Bool {sheetInset.isHidden = !visible}
            return
        }
        guard message.name == "bridge", let text = message.body as? String, text.utf8.count <= 642*1024,
              let request = try? JSONSerialization.jsonObject(with:Data(text.utf8)) as? [String:Any],
              let id = request["id"] as? Int, let action = request["action"] as? String else {return}
        guard text.utf8.count <= 100000 || action=="historyCache" || action=="fileCache" || (action=="shareMessage" && request["format"] as? String == "pdf") else {
            deliver(id,["ok":false,"error":"BAD_INPUT"]);return
        }
        switch action {
        case "readMessage", "stopReading":
            guard let token=request["token"] as? String,token.count==32 else {
                deliver(id,["ok":false,"error":"BAD_INPUT"]);return
            }
            if action=="stopReading" {messages.stop(token)}
            else if let body=request["text"] as? String,!body.isEmpty {
                messages.read(body,token:token){ [weak self] key,failed in
                    self?.web.callAsyncJavaScript("window.messageReadEnded(token,failed)",
                        arguments:["token":key,"failed":failed],in:nil,in:.page,completionHandler:nil)
                }
            }else{deliver(id,["ok":false,"error":"BAD_INPUT"]);return}
            deliver(id,["ok":true,"data":true])
        case "shareMessage":
            guard let body=request["text"] as? String,!body.isEmpty,let format=request["format"] as? String else {
                deliver(id,["ok":false,"error":"BAD_INPUT"]);return
            }
            messages.share(body,format:format,request:id,on:self){ [weak self] result in self?.deliver(id,result) }
        case "cancelShare":
            guard let pending=request["request"] as? Int,pending>0 else {
                deliver(id,["ok":false,"error":"BAD_INPUT"]);return
            }
            messages.cancelShare(pending)
            deliver(id,["ok":true,"data":true])
        case "savePart", "copyImagePart", "shareFilePart":savePart(id,request)
        case "cancelSave":
            if exportCall==nil {transfer.cancel(request)}
            deliver(id,["ok":true,"data":true])
        case "dictate", "finishVoice", "cancelVoice":
            guard let token=request["token"] as? String, token.count == 32 else {
                deliver(id,["ok":false,"error":"BAD_INPUT"]);return
            }
            if action == "dictate" {
                speech.start(token, preview:{ [weak self] text in
                    self?.web.callAsyncJavaScript("window.voicePreview(token, text)",arguments:["token":token,"text":text],in:nil,in:.page,completionHandler:nil)
                },level:{ [weak self] value in
                    self?.web.callAsyncJavaScript("window.voiceLevel(token, value)",arguments:["token":token,"value":value],in:nil,in:.page,completionHandler:nil)
                },reply:{ [weak self] result in self?.deliver(id,result) })
            } else {
                speech.stop(token, cancel:action == "cancelVoice")
                deliver(id,["ok":true,"data":true])
            }
        case "appInfo":
            guard let file=Bundle.main.url(forResource:"version",withExtension:"txt"),
                  let version=try? String(contentsOf:file,encoding:.utf8) else {
                deliver(id,["ok":false,"error":"UPDATE_FAILED"]);return
            }
            deliver(id,["ok":true,"data":["name":"Agent Bridge","version":version.trimmingCharacters(in:.whitespacesAndNewlines)]])
        case "releases":
            Task { [weak self] in
                do {
                    let url=URL(string:"https://github.com/verdenmax/agent-bridge/releases.atom")!
                    let config=URLSessionConfiguration.ephemeral
                    config.timeoutIntervalForResource=25
                    let session=URLSession(configuration:config)
                    defer { session.invalidateAndCancel() }
                    let (stream,response)=try await session.bytes(from:url)
                    guard response.url == url, let http=response as? HTTPURLResponse else {
                        throw URLError(.badServerResponse)
                    }
                    guard http.statusCode == 200 else {
                        let reason=http.statusCode == 429 ? "UPDATE_LIMIT" :
                            http.statusCode == 403 ? "UPDATE_DENIED" : "UPDATE_SERVICE"
                        self?.deliver(id,["ok":false,"error":reason])
                        return
                    }
                    var data=Data()
                    for try await byte in stream {
                        guard data.count<1048576 else {throw URLError(.dataLengthExceedsMaximum)}
                        data.append(byte)
                    }
                    self?.deliver(id,["ok":true,"data":String(decoding:data,as:UTF8.self)])
                } catch {self?.deliver(id,["ok":false,"error":"UPDATE_FAILED"])}
            }
        case "openLink":
            guard let value=request["url"] as? String, let url=URL(string:value),
                  let scheme=url.scheme, ["http","https"].contains(scheme),
                  url.host != nil,url.user == nil,url.password == nil else {
                deliver(id,["ok":false,"error":"BAD_INPUT"]);return
            }
            UIApplication.shared.open(url,options:[:]) { [weak self] ok in
                self?.deliver(id,["ok":ok,"error":"NO_HANDLER"])
            }
        case "historyCache","fileCache":
            HistoryCache.queue.async { [weak self] in
                let result:[String:Any]
                do {result=["ok":true,"data":try HistoryCache.perform(request)]}
                catch {result=["ok":false,"error":"DEVICE_STORAGE"]}
                DispatchQueue.main.async { [weak self] in self?.deliver(id,result) }
            }
        case "load", "save", "forget", "takeTour", "fileDisplay", "quotaDisplay":
            deliver(id,ComputerBook.perform(action,request,store:.standard))
        case "permissionStatus":
            deliver(id,["ok":true,"data":[
                "camera":AVCaptureDevice.authorizationStatus(for:.video) == .authorized,
                "microphone":AVCaptureDevice.authorizationStatus(for:.audio) == .authorized,
                "recognition":SFSpeechRecognizer.authorizationStatus() == .authorized
            ]])
        case "systemSettings":
            guard let url=URL(string:UIApplication.openSettingsURLString) else {
                deliver(id,["ok":false,"error":"NO_HANDLER"]);return
            }
            UIApplication.shared.open(url,options:[:]) { [weak self] ok in
                self?.deliver(id,["ok":ok,"data":ok,"error":"NO_HANDLER"])
            }
        case "scan":
            AVCaptureDevice.requestAccess(for:.video) { [weak self] allowed in
                DispatchQueue.main.async {
                    guard let owner = self, !owner.pageLost else {return}
                    guard allowed else {
                        owner.deliver(id,["ok":false,"error":"CAMERA_PERMISSION"]);return
                    }
                    guard owner.presentedViewController == nil else {
                        owner.deliver(id,["ok":false,"error":"BUSY"]);return
                    }
                    let scanner = Scanner()
                    scanner.modalPresentationStyle = .fullScreen
                    scanner.finish = { [weak owner] value in owner?.deliver(id,value) }
                    owner.present(scanner,animated:true)
                }
            }
        default:
            if action=="disconnect" {
                pendingRPCs.cancel()
                pendingRPCs=PendingRPCs()
                // A completed export already belongs to its system picker.
                transfer=DocumentTransfer()
                messages.background()
            }
            // The page waits 39 seconds and Rust allows 35 seconds per call.
            let pending=pendingRPCs,deadline=DispatchTime.now()+4
            DispatchQueue.global(qos:.userInitiated).async { [weak self] in
                let result:[String:Any]
                if action=="rpc" {
                    result=pending.perform(before:deadline) {Device.rpc(text)}
                } else {result=Device.rpc(text)}
                DispatchQueue.main.async { [weak self] in self?.deliver(id,result) }
            }
        }
    }
}
