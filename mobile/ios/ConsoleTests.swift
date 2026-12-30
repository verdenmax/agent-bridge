import UIKit
import WebKit
import XCTest
@testable import AgentBridge

final class ConsoleTests: XCTestCase {
    func testComputerBook() throws {
        let suite="app.agentbridge.tests."+UUID().uuidString
        let store=try XCTUnwrap(UserDefaults(suiteName:suite))
        defer {store.removePersistentDomain(forName:suite)}
        func save(_ target:Any, routeOnly:Bool=false) -> [String:Any] {
            ComputerBook.perform("save",["target":target,"routeOnly":routeOnly],store:store)
        }
        func load() -> [String:Any] {ComputerBook.perform("load",[:],store:store)}
        let first=["to":["id":"one"]],second=["to":["id":"two"]]
        let entries=[["target":first],["target":second]]
        var book:[String:Any]=["entries":entries,"active":"one","preferred":"two"]
        XCTAssertTrue(load()["data"] is NSNull)
        XCTAssertEqual(ComputerBook.perform("takeTour",[:],store:store)["data"] as? Bool,true)
        XCTAssertFalse(store.bool(forKey:ComputerBook.compactFilesKey))
        store.set(true,forKey:ComputerBook.compactFilesKey)
        XCTAssertEqual(ComputerBook.fileMode(store),"compact")
        XCTAssertEqual(save(first)["ok"] as? Bool,true)
        XCTAssertEqual(save(book,routeOnly:true)["ok"] as? Bool,true)
        let stored=try XCTUnwrap(store.data(forKey:"target"))
        let invalidTargets:[Any]=[["to":["id":42]],["to":["id":""]],["to":"missing"]]
        for invalid in invalidTargets {
            XCTAssertEqual(save(invalid)["error"] as? String,"BAD_TICKET")
        }
        book["active"]="two"
        XCTAssertEqual(save(book,routeOnly:true)["error"] as? String,"STALE_BINDING")
        XCTAssertEqual(store.data(forKey:"target"),stored)
        XCTAssertEqual(save(book)["ok"] as? Bool,true)
        let current=try XCTUnwrap(load()["data"] as? [String:Any])
        XCTAssertEqual(current["active"] as? String,"two")
        store.set(Data("{".utf8),forKey:"target")
        XCTAssertEqual(load()["error"] as? String,"DEVICE_STORAGE")
        XCTAssertEqual(ComputerBook.perform("forget",[:],store:store)["ok"] as? Bool,true)
        XCTAssertEqual(ComputerBook.perform("takeTour",[:],store:store)["data"] as? Bool,false)
        let display=#"{"order":["claude","codex"],"disabled":["codex"]}"#
        XCTAssertEqual(ComputerBook.perform("quotaDisplay",["value":display],store:store)["ok"] as? Bool,true)
        XCTAssertEqual(ComputerBook.perform("quotaDisplay",["value":String(repeating:"x",count:513)],store:store)["error"] as? String,"BAD_INPUT")
        XCTAssertEqual(store.string(forKey:ComputerBook.quotaDisplayKey),display)
        XCTAssertEqual(ComputerBook.perform("fileDisplay",[:],store:store)["error"] as? String,"BAD_INPUT")
        XCTAssertEqual(ComputerBook.fileMode(store),"compact")
        for mode in ["inline","large","compact"] {
            XCTAssertEqual(ComputerBook.perform("fileDisplay",["mode":mode],store:store)["ok"] as? Bool,true)
            XCTAssertEqual(ComputerBook.fileMode(store),mode)
        }
        XCTAssertTrue(load()["data"] is NSNull)
        XCTAssertEqual(save(first,routeOnly:true)["error"] as? String,"STALE_BINDING")
    }
    func testPartialExportCancellation() {
        func part(_ token:String, _ offset:Int) -> [String:Any] {
            ["token":token,"offset":offset,"data":"QQ==","finish":false,"name":"附件.txt"]
        }
        var pending=DocumentTransfer()
        XCTAssertNotNil(pending.append(part("old",0)))
        pending.cancel(["token":"old"])
        XCTAssertTrue(pending.bytes.isEmpty)
        XCTAssertNil(pending.append(part("old",1)))
        XCTAssertNotNil(pending.append(part("new",0)))
        pending.cancel(["token":"old"])
        XCTAssertNil(pending.append(part("old",1)))
        XCTAssertNotNil(pending.append(part("new",1)))
        XCTAssertEqual(pending.bytes,Data("AA".utf8))
        var copy=part("image",0)
        copy["action"]="copyImagePart"
        var clip=DocumentTransfer()
        XCTAssertNotNil(clip.append(copy))
        XCTAssertTrue(clip.clipboard)
        XCTAssertNil(clip.append(part("image",1)))
        XCTAssertTrue(clip.bytes.isEmpty)
        XCTAssertNotNil(clip.append(copy))
        clip.background()
        copy["offset"]=1
        XCTAssertNil(clip.append(copy))
        XCTAssertTrue(clip.bytes.isEmpty)
        var share=part("share",0)
        share["action"]="shareFilePart"
        XCTAssertNotNil(clip.append(share))
        XCTAssertTrue(clip.sharing)
        XCTAssertNil(clip.append(part("share",1)))
        XCTAssertTrue(clip.bytes.isEmpty)
        XCTAssertNotNil(clip.append(share))
        clip.background()
        XCTAssertTrue(clip.bytes.isEmpty)
        pending.background()
        XCTAssertEqual(pending.bytes,Data("AA".utf8))
        var last=part("new",2)
        last["name"]="其他.txt"
        XCTAssertNil(pending.append(last))
        XCTAssertTrue(pending.bytes.isEmpty)
        XCTAssertNotNil(pending.append(part("dup",0)))
        XCTAssertNil(pending.append(part("dup",0)))
        XCTAssertTrue(pending.bytes.isEmpty)
        last=part("long",0)
        last["name"]=String(repeating:"字",count:86)
        XCTAssertNil(pending.append(last))
        XCTAssertTrue(pending.bytes.isEmpty)
        last=part("retry",0)
        last["finish"]=true
        XCTAssertEqual(pending.append(last)?.finish,true)
        XCTAssertEqual(pending.bytes,Data("A".utf8))
    }
    func testCancelledAndExpiredCallsNeverStart() {
        let old=PendingRPCs()
        let queue=DispatchQueue(label:"app.agentbridge.tests.deferred")
        let completed=expectation(description:"retired call resolved")
        queue.suspend()
        queue.async {
            let result=old.perform(before:.now()+60) {
                XCTFail("queued request reached the previous computer")
                return [:]
            }
            XCTAssertEqual(result["error"] as? String,"OFFLINE")
            completed.fulfill()
        }
        old.cancel()
        queue.resume()
        wait(for:[completed],timeout:10)

        let current=PendingRPCs()
        var calls=0
        let send:()->[String:Any]={calls+=1;return ["ok":true]}
        let late=current.perform(before:.now(),send)
        XCTAssertEqual(late["error"] as? String,"OFFLINE")
        XCTAssertEqual(current.perform(before:.now()+60,send)["ok"] as? Bool,true)
        XCTAssertEqual(calls,1)
    }
    func testSingleMessageExport() throws {
        let image=try MessageActions.image("一条消息")
        XCTAssertEqual(image.size.width,1080)
        let text=String(repeating:"一行内容\n",count:100)
        let url=try MessageActions.pdf(text)
        defer {try? FileManager.default.removeItem(at:url)}
        let doc=try XCTUnwrap(CGPDFDocument(url as CFURL))
        XCTAssertGreaterThan(doc.numberOfPages,1)
        XCTAssertThrowsError(try MessageActions.image(String(repeating:text,count:4)))
    }
    @MainActor
    func testPairingGuideDoesNotCoverActions() throws {
        // Laying out the controller does not start capture or request permission.
        let scanner=AgentBridge.Scanner()
        let view=try XCTUnwrap(scanner.view)
        let guide=try XCTUnwrap(view.subviews.compactMap { $0 as? ScanGuide }.first)
        let controls=view.subviews.compactMap { $0 as? UIButton }
        XCTAssertEqual(controls.count,2)
        let labels=view.subviews.compactMap { $0 as? UILabel }
        func checkLayout(_ size: CGSize) {
            view.frame=CGRect(origin:.zero,size:size)
            view.setNeedsLayout()
            view.layoutIfNeeded()
            let box=guide.convert(guide.box,to:view)
            XCTAssertGreaterThan(box.width,120)
            // Conversion to the parent view can round the two edges independently.
            XCTAssertEqual(box.width,box.height,accuracy:0.001)
            for label in labels where !label.isHidden {
                XCTAssertTrue(view.bounds.contains(label.frame))
                XCTAssertFalse(label.frame.intersects(box))
                XCTAssertFalse(controls.contains { $0.frame.intersects(label.frame) })
                if label.numberOfLines == 0 {
                    let fit=label.sizeThatFits(CGSize(width:label.bounds.width,height:.greatestFiniteMagnitude))
                    XCTAssertLessThanOrEqual(fit.height,label.bounds.height)
                }
            }
            for button in controls {
                XCTAssertTrue(view.bounds.contains(button.frame))
                XCTAssertGreaterThanOrEqual(button.frame.height,44)
                XCTAssertFalse(button.frame.intersects(box))
            }
        }
        let sizes=[CGSize(width:320,height:568),CGSize(width:393,height:852),CGSize(width:568,height:290)]
        sizes.forEach(checkLayout)
        let large=UITraitCollection(preferredContentSizeCategory:.accessibilityExtraExtraExtraLarge)
        for label in labels {
            let style:UIFont.TextStyle = label.numberOfLines == 0 ? .subheadline : .headline
            label.font = .preferredFont(forTextStyle:style,compatibleWith:large)
        }
        for button in controls where button.currentTitle != nil {
            button.titleLabel?.font = .preferredFont(forTextStyle:.headline,compatibleWith:large)
        }
        sizes.forEach(checkLayout)
    }
    @MainActor
    func testPageLossOffersManualRecovery() throws {
        let owner=Console()
        let web=try XCTUnwrap(owner.view.subviews.compactMap { $0 as? WKWebView }.first)
        owner.webViewWebContentProcessDidTerminate(web)
        XCTAssertNil(web.superview)
        let panel=try XCTUnwrap(owner.view.subviews.compactMap { $0 as? UIStackView }.first)
        let retry=try XCTUnwrap(panel.arrangedSubviews.compactMap { $0 as? UIButton }.first)
        XCTAssertEqual(retry.currentTitle,"重新打开")
        XCTAssertTrue(retry.isEnabled)
    }
    @MainActor
    func testSessionMenuAndNativeBridge() async throws {
        // A keyboard or other system window can temporarily be the key window.
        let window = try XCTUnwrap((UIApplication.shared.delegate as? AppDelegate)?.window)
        let view = try XCTUnwrap(window.rootViewController?.view)
        let web = try XCTUnwrap(view.subviews.compactMap { $0 as? WKWebView }.first)
        let ready = "typeof window.bridgeResult === 'function' && !document.getElementById('welcome').hidden"
        var loaded = false
        for _ in 0..<150 {
            if try await web.evaluateJavaScript(ready) as? Bool == true {
                loaded = true
                break
            }
            try await Task.sleep(nanoseconds: 200_000_000)
        }
        guard loaded else { return XCTFail("Bundled UI did not start") }
        view.layoutIfNeeded()
        XCTAssertGreaterThan(web.bounds.height, 0)
        let safe=view.safeAreaLayoutGuide.layoutFrame
        XCTAssertEqual(web.frame.minY,safe.minY,accuracy:1)
        XCTAssertEqual(web.frame.maxY,safe.maxY,accuracy:1)
        let background=try XCTUnwrap(view.backgroundColor).resolvedColor(with:view.traitCollection)
        var white:CGFloat=0
        XCTAssertTrue(background.getWhite(&white,alpha:nil))
        let shade=Int((white*255).rounded())
        let pageColor=try await web.evaluateJavaScript("getComputedStyle(document.getElementById('welcome')).backgroundColor")
        XCTAssertEqual(pageColor as? String,"rgb(\(shade), \(shade), \(shade))")
        let inset = try XCTUnwrap((window.rootViewController as? Console)?.sheetInset)
        XCTAssertTrue(inset.isHidden)
        let sheetColor = try await web.evaluateJavaScript("""
            (()=>{const viewer=document.getElementById("fileViewer");
            viewer.showModal();return getComputedStyle(viewer).backgroundColor})()
            """)
        for _ in 0..<50 where inset.isHidden { try await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertFalse(inset.isHidden)
        XCTAssertEqual(inset.frame.minY,safe.maxY,accuracy:1)
        XCTAssertEqual(inset.frame.maxY,view.bounds.maxY,accuracy:1)
        XCTAssertEqual(web.frame.maxY,safe.maxY,accuracy:1)
        let surface = try XCTUnwrap(inset.backgroundColor).resolvedColor(with:view.traitCollection)
        XCTAssertTrue(surface.getWhite(&white,alpha:nil))
        let tone = Int((white*255).rounded())
        XCTAssertEqual(sheetColor as? String,"rgb(\(tone), \(tone), \(tone))")
        _ = try await web.evaluateJavaScript("document.getElementById('fileViewer').close()")
        for _ in 0..<50 where !inset.isHidden { try await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertTrue(inset.isHidden)
        for contract in ["menu_contract", "math_contract", "cache_contract"] {
            let file = try XCTUnwrap(Bundle(for: ConsoleTests.self).url(forResource: contract, withExtension: "js"))
            let script = try String(contentsOf: file, encoding: .utf8)
            let result = try await web.callAsyncJavaScript("return await (\n\(script)\n)", arguments: [:], in: nil, contentWorld: .page)
            XCTAssertEqual(result as? Bool, true, contract)
        }
        // Keep the identity in the page. Only a non-sensitive stage name crosses
        // XCTest's boundary, even when the asynchronous native reply fails.
        _ = try await web.evaluateJavaScript("""
            window.bridgeProbe = "version";
            (async () => {
                const info = await native({action:"appInfo"});
                if (!info.version.startsWith("v")) return "invalid version";
                window.bridgeProbe = "system permissions";
                const grants = await native({action:"permissionStatus"});
                if (!["camera","microphone","recognition"].every(key=>typeof grants[key]==="boolean"))
                    return "missing permission status";
                window.bridgeProbe = "identity";
                const first = await native({action:"identity"});
                if (typeof first !== "string" || !first) return "empty identity";
                window.bridgeProbe = "repeat identity";
                const second = await native({action:"identity"});
                return first === second ? "passed" : "unstable identity";
            })().then(stage => window.bridgeProbe = stage,
                      () => window.bridgeProbe += " failed");
            true;
            """)
        var stage = "starting"
        for _ in 0..<300 {
            stage = try await web.evaluateJavaScript("window.bridgeProbe") as? String ?? "missing probe"
            if !["version", "system permissions", "identity", "repeat identity"].contains(stage) { break }
            try await Task.sleep(nanoseconds: 200_000_000)
        }
        XCTAssertEqual(stage, "passed")
    }
}
