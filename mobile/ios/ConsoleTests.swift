import UIKit
import WebKit
import XCTest

final class ConsoleTests: XCTestCase {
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
        // Verify the app, Keychain and Rust ABI without logging device identities.
        let result = try await web.callAsyncJavaScript("""
            const info = await native({action:"appInfo"});
            const first = await native({action:"identity"});
            return info.version.startsWith("v") && !!first && first === await native({action:"identity"});
            """, arguments: [:], in: nil, in: .page)
        XCTAssertEqual(result as? Bool, true)
    }
}
