//! Guide: docs/components/clients.md
import UIKit
import AVFoundation

/// The preview and this guide share a coordinate system inside the safe area.
final class ScanGuide: UIView {
    var reservedEdge: CGFloat = 0 {
        didSet { if reservedEdge != oldValue { setNeedsDisplay() } }
    }
    var box: CGRect {
        let size = max(0, min(bounds.width * 0.76, 354, bounds.height - 2 * reservedEdge))
        return CGRect(x: bounds.midX - size/2, y: bounds.midY - size/2, width: size, height: size)
    }

    override func draw(_ rect: CGRect) {
        guard let context = UIGraphicsGetCurrentContext() else { return }
        let frame = box, radius = min(26, frame.width/4)
        let edge = UIBezierPath(roundedRect:frame,cornerRadius:radius)
        let shade = UIBezierPath(rect:bounds)
        shade.append(edge)
        shade.usesEvenOddFillRule = true
        UIColor(white:0.025,alpha:0.67).setFill()
        shade.fill()
        UIColor.white.withAlphaComponent(0.33).setStroke()
        edge.stroke()
        context.translateBy(x:bounds.midX,y:bounds.midY)
        let start = -frame.width/2, end = start + radius
        let corner = UIBezierPath()
        corner.move(to:CGPoint(x:start,y:start+radius*1.55))
        corner.addLine(to:CGPoint(x:start,y:end))
        corner.addArc(withCenter:CGPoint(x:end,y:end),radius:radius,
                      startAngle:.pi,endAngle:1.5 * .pi,clockwise:true)
        corner.addLine(to:CGPoint(x:start+radius*1.55,y:start))
        corner.lineWidth = 4
        corner.lineCapStyle = .round
        UIColor.white.setStroke()
        for _ in 0..<4 {
            corner.stroke()
            context.rotate(by:.pi/2)
        }
    }
}

final class Scanner: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var finish: (([String:Any])->Void)?
    private let session = AVCaptureSession()
    private let queue = DispatchQueue(label:"app.agentbridge.camera")
    private let output = AVCaptureMetadataOutput()
    private var preview: AVCaptureVideoPreviewLayer?
    private let guide = ScanGuide()
    private let hint = UILabel()
    private let titleLabel = UILabel()
    private let cancel = UIButton(type:.system)
    private let manual = UIButton(type:.system)
    override var prefersStatusBarHidden: Bool { false }
    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guide.isOpaque = false
        guide.contentMode = .redraw
        view.addSubview(guide)
        titleLabel.text = "扫码配对"
        titleLabel.font = .preferredFont(forTextStyle:.headline)
        titleLabel.accessibilityTraits.insert(.header)
        titleLabel.adjustsFontSizeToFitWidth = true
        titleLabel.minimumScaleFactor = 0.75
        hint.numberOfLines = 0
        hint.text = "将电脑上的配对二维码放入框内"
        hint.font = .preferredFont(forTextStyle:.subheadline)
        for label in [titleLabel,hint] {
            label.textColor = .white
            label.textAlignment = .center
            label.adjustsFontForContentSizeCategory = true
            view.addSubview(label)
        }
        cancel.setImage(UIImage(systemName:"xmark"),for:.normal)
        cancel.tintColor = .white
        cancel.backgroundColor = UIColor.black.withAlphaComponent(0.34)
        cancel.layer.cornerRadius = 24
        cancel.accessibilityLabel = "取消扫码"
        cancel.addTarget(self,action:#selector(stop),for:.touchUpInside)
        view.addSubview(cancel)
        manual.setTitle("粘贴配对信息",for:.normal)
        manual.titleLabel?.font = .preferredFont(forTextStyle:.headline)
        manual.titleLabel?.adjustsFontForContentSizeCategory = true
        manual.titleLabel?.adjustsFontSizeToFitWidth = true
        manual.setTitleColor(.black,for:.normal)
        manual.backgroundColor = .white
        manual.addTarget(self,action:#selector(pasteInstead),for:.touchUpInside)
        view.addSubview(manual)
        NotificationCenter.default.addObserver(self,selector:#selector(stop),
            name:UIApplication.didEnterBackgroundNotification,object:nil)
    }

    override func viewDidAppear(_ animated:Bool) {
        super.viewDidAppear(animated)
        guard preview==nil, finish != nil else {return}
        guard let device = AVCaptureDevice.default(for:.video),
              let input = try? AVCaptureDeviceInput(device:device), session.canAddInput(input)
        else {done(["ok":false,"error":"CAMERA_UNAVAILABLE"]);return}
        session.addInput(input)
        guard session.canAddOutput(output) else {done(["ok":false,"error":"CAMERA_UNAVAILABLE"]);return}
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self,queue:.main)
        guard output.availableMetadataObjectTypes.contains(.qr) else {done(["ok":false,"error":"CAMERA_UNAVAILABLE"]);return}
        output.metadataObjectTypes = [.qr]
        let layer = AVCaptureVideoPreviewLayer(session:session)
        layer.videoGravity = .resizeAspectFill
        view.layer.insertSublayer(layer,at:0)
        preview=layer
        layoutScanner()
        NotificationCenter.default.addObserver(self,selector:#selector(cameraFailed),
            name:AVCaptureSession.runtimeErrorNotification,object:session)
        queue.async { [weak self, session] in
            session.startRunning()
            if !session.isRunning { self?.cameraFailed() }
        }
    }
    @objc private func cameraFailed() {
        DispatchQueue.main.async { [weak self] in
            self?.done(["ok":false,"error":"CAMERA_UNAVAILABLE"])
        }
    }
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        layoutScanner()
    }
    private func layoutScanner() {
        let area = view.safeAreaLayoutGuide.layoutFrame
        guide.frame = area
        let compact = area.height < 452
        let bottom: CGFloat = compact ? 8 : 20
        cancel.frame = CGRect(x:area.minX+12,y:area.minY+8,width:48,height:48)
        let titleHeight = max(48,ceil(titleLabel.font.lineHeight))
        titleLabel.frame = CGRect(x:area.minX+64,y:area.minY+8,width:max(0,area.width-128),height:titleHeight)
        let width = max(0,min(max(200,manual.intrinsicContentSize.width+44),area.width-24))
        let height = max(52,ceil(manual.titleLabel?.font.lineHeight ?? 0) + (compact ? 4 : 10))
        manual.frame = CGRect(x:area.midX-width/2,y:area.maxY-bottom-height,width:width,height:height)
        manual.layer.cornerRadius = height/2

        // Measure Dynamic Type before committing the shared drawing and detection region.
        let hintWidth = max(0,area.width-32)
        let lines = ceil(hint.sizeThatFits(CGSize(width:hintWidth,height:.greatestFiniteMagnitude)).height)
        let edge = max(titleHeight+8,height+bottom)+6
        let withHint = max(edge,height+bottom+lines+18)
        hint.isHidden = compact || area.height-2*withHint < 160
        guide.reservedEdge = hint.isHidden ? edge : withHint
        let box = guide.box
        hint.frame = CGRect(x:area.minX+16,y:area.minY+box.maxY+10,width:hintWidth,height:lines)
        if let layer = preview {
            layer.frame = area
            output.rectOfInterest = layer.metadataOutputRectConverted(fromLayerRect:box)
        }
    }
    @objc private func pasteInstead(){done(["ok":true,"data":["manual":true]])}
    @objc private func stop(){done(["ok":false,"error":"CANCELLED"])}
    private func done(_ value:[String:Any]) {
        guard let callback=finish else {return}
        finish=nil
        queue.async { [session] in session.stopRunning() }
        dismiss(animated:true){callback(value)}
    }
    func metadataOutput(_ output:AVCaptureMetadataOutput, didOutput metadataObjects:[AVMetadataObject],
                        from connection:AVCaptureConnection) {
        guard let preview else { return }
        for case let code as AVMetadataMachineReadableCodeObject in metadataObjects {
            guard let rect=preview.transformedMetadataObject(for:code)?.bounds,
                  guide.box.contains(CGPoint(x:rect.midX,y:rect.midY)),
                  let text=code.stringValue else { continue }
            done(["ok":true,"data":text])
            return
        }
    }
}
