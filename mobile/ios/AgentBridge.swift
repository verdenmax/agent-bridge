import UIKit
import WebKit
import AVFoundation
import Security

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
    static let key: Data? = {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "app.agentbridge",
            kSecAttrAccount as String: "iroh"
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
    }()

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

// Legacy single-computer targets and current directories share the same
// active peer check. Route edits must never switch the selected computer.
enum ComputerBook {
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
    private(set) var bytes=Data()
    mutating func cancel(_ request:[String:Any]) {
        if let key=request["token"] as? String,key==token {self=DocumentTransfer()}
    }
    mutating func append(_ request:[String:Any]) -> (name:String, finish:Bool)? {
        guard let key=request["token"] as? String,!key.isEmpty,
              let offset=request["offset"] as? Int,
              let name=request["name"] as? String, !name.isEmpty, name != ".", name != "..",
              name.utf8.count<=255, !name.contains("/"), !name.contains("\\"), !name.contains("\0"),
              let encoded=request["data"] as? String, let data=Data(base64Encoded:encoded), data.count<=32768,
              let finish=request["finish"] as? Bool,
              offset==0 ? key != token : key==token && filename.utf8.elementsEqual(name.utf8) && offset==bytes.count,
              offset<=32*1024*1024-data.count else {
            cancel(request)
            return nil
        }
        if offset==0 {bytes=Data();token=key;filename=name}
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
        guard let part=transfer.append(request) else {deliver(id,["ok":false,"error":"SAVE_FAILED"]);return}
        guard part.finish else {deliver(id,["ok":true,"data":true]);return}
        guard presentedViewController==nil,viewIfLoaded?.window != nil else {
            transfer.cancel(request)
            deliver(id,["ok":false,"error":"BUSY"]);return
        }
        let dir=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString,isDirectory:true)
        exportFolder=dir
        exportCall=id
        do {
            try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:false)
            let url=dir.appendingPathComponent(part.name,isDirectory:false)
            try transfer.bytes.write(to:url,options:.completeFileProtection)
            transfer=DocumentTransfer()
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
        NotificationCenter.default.addObserver(self, selector:#selector(cancelDictation), name:UIApplication.didEnterBackgroundNotification, object:nil)
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(self, name:"bridge")
        web = WKWebView(frame:.zero, configuration:config)
        web.navigationDelegate = self
        web.scrollView.contentInsetAdjustmentBehavior = .never
        // Keep the document and every dialog inside the system safe area.
        view.backgroundColor = .systemBackground
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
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
        cancelDictation()
        if presentedViewController is Scanner {dismiss(animated:false)}
        webView.removeFromSuperview()
        // Replacing the root also isolates callbacks from the old request sequence.
        let retry = UIButton(type:.system)
        retry.setTitle("重新打开",for:.normal)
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
    @objc private func cancelDictation() { speech.cancel();messages.background() }
    private func deliver(_ id:Int, _ result:[String:Any]) {
        guard !pageLost else {return}
        web.callAsyncJavaScript("window.bridgeResult(id, result)", arguments:["id":id,"result":result],
                                in:nil, in:.page, completionHandler:nil)
    }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard !pageLost, message.frameInfo.isMainFrame, web.url == page,
              let text = message.body as? String, text.utf8.count <= 642*1024,
              let request = try? JSONSerialization.jsonObject(with:Data(text.utf8)) as? [String:Any],
              let id = request["id"] as? Int, let action = request["action"] as? String else {return}
        guard text.utf8.count <= 100000 || (action=="shareMessage" && request["format"] as? String == "pdf") else {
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
            messages.share(body,format:format,on:self){ [weak self] result in self?.deliver(id,result) }
        case "savePart":savePart(id,request)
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
                    guard response.url == url, (response as? HTTPURLResponse)?.statusCode == 200 else {
                        throw URLError(.badServerResponse)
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
        case "load", "save", "forget":
            deliver(id,ComputerBook.perform(action,request,store:.standard))
        case "scan":
            AVCaptureDevice.requestAccess(for:.video) { [weak self] allowed in
                DispatchQueue.main.async {
                    guard let owner = self, !owner.pageLost else {return}
                    guard allowed, owner.presentedViewController == nil else {
                        owner.deliver(id,["ok":false,"error":"CAMERA"]);return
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

final class Scanner: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var finish: (([String:Any])->Void)?
    private let session = AVCaptureSession()
    private let queue = DispatchQueue(label:"app.agentbridge.camera")
    private var preview: AVCaptureVideoPreviewLayer?
    override var prefersStatusBarHidden: Bool { false }
    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidAppear(_ animated:Bool) {
        super.viewDidAppear(animated)
        guard let device = AVCaptureDevice.default(for:.video),
              let input = try? AVCaptureDeviceInput(device:device), session.canAddInput(input)
        else {done(["ok":false,"error":"CAMERA"]);return}
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else {done(["ok":false,"error":"CAMERA"]);return}
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self,queue:.main)
        guard output.availableMetadataObjectTypes.contains(.qr) else {done(["ok":false,"error":"CAMERA"]);return}
        output.metadataObjectTypes = [.qr]
        let layer = AVCaptureVideoPreviewLayer(session:session)
        view.backgroundColor = .black
        layer.frame=view.safeAreaLayoutGuide.layoutFrame
        layer.videoGravity = .resizeAspectFill
        view.layer.addSublayer(layer)
        preview=layer
        let cancel = UIButton(type:.system)
        cancel.setTitle("取消扫码",for:.normal)
        cancel.backgroundColor = .white
        cancel.layer.cornerRadius = 16
        cancel.translatesAutoresizingMaskIntoConstraints = false
        cancel.addTarget(self,action:#selector(stop),for:.touchUpInside)
        view.addSubview(cancel)
        NSLayoutConstraint.activate([
            cancel.centerXAnchor.constraint(equalTo:view.safeAreaLayoutGuide.centerXAnchor),
            cancel.bottomAnchor.constraint(equalTo:view.safeAreaLayoutGuide.bottomAnchor,constant:-24),
            cancel.widthAnchor.constraint(equalToConstant:140),
            cancel.heightAnchor.constraint(equalToConstant:48)
        ])
        queue.async { [session] in session.startRunning() }
    }
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame=view.safeAreaLayoutGuide.layoutFrame
    }
    @objc private func stop(){done(["ok":false,"error":"CANCELLED"])}
    private func done(_ value:[String:Any]) {
        guard let callback=finish else {return}
        finish=nil
        queue.async { [session] in session.stopRunning() }
        dismiss(animated:true){callback(value)}
    }
    func metadataOutput(_ output:AVCaptureMetadataOutput, didOutput metadataObjects:[AVMetadataObject],
                        from connection:AVCaptureConnection) {
        if let record=metadataObjects.first as? AVMetadataMachineReadableCodeObject, let text=record.stringValue {
            done(["ok":true,"data":text])
        }
    }
}
