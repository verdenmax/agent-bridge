import UIKit
import WebKit
import XCTest
@testable import AgentBridge

final class ConsoleTests: XCTestCase {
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
        let window = try XCTUnwrap(UIApplication.shared.windows.first(where: { $0.isKeyWindow }))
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
        XCTAssertGreaterThanOrEqual(web.frame.minY, view.safeAreaInsets.top - 1)
        let file = try XCTUnwrap(Bundle(for: ConsoleTests.self).url(forResource: "menu_contract", withExtension: "js"))
        let script = try String(contentsOf: file, encoding: .utf8)
        let menu = try await web.evaluateJavaScript(script)
        XCTAssertEqual(menu as? Bool, true)
        // Keep the identity in the page. Only a non-sensitive stage name crosses
        // XCTest's boundary, even when the asynchronous native reply fails.
        _ = try await web.evaluateJavaScript("""
            window.bridgeProbe = "version";
            (async () => {
                const info = await native({action:"appInfo"});
                if (!info.version.startsWith("v")) return "invalid version";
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
            if !["version", "identity", "repeat identity"].contains(stage) { break }
            try await Task.sleep(nanoseconds: 200_000_000)
        }
        XCTAssertEqual(stage, "passed")
    }
}
