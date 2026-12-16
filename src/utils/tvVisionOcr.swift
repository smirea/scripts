import AppKit
import CoreGraphics
import Foundation
import Vision

guard CommandLine.arguments.count >= 2 else {
  fputs("Usage: tv-vision-ocr <image-path>\n", stderr)
  exit(1)
}

let imagePath = CommandLine.arguments[1]
guard let nsImage = NSImage(contentsOfFile: imagePath),
  let cgImage = nsImage.cgImage(forProposedRect: nil, context: nil, hints: nil)
else {
  fputs("Failed to load image at \(imagePath)\n", stderr)
  exit(1)
}

let width = cgImage.width
let height = cgImage.height

let colorSpace = CGColorSpaceCreateDeviceRGB()
var pixels = [UInt8](repeating: 0, count: width * height * 4)
guard
  let ctx = CGContext(
    data: &pixels,
    width: width,
    height: height,
    bitsPerComponent: 8,
    bytesPerRow: width * 4,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
  )
else {
  fputs("Failed to allocate RGBA bitmap context\n", stderr)
  exit(1)
}
ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))

func pixelSample(x: Int, y: Int) -> (lum: Double, alpha: Double) {
  let cx = max(0, min(width - 1, x))
  let cy = max(0, min(height - 1, y))
  let idx = (cy * width + cx) * 4
  let alpha = Double(pixels[idx + 3]) / 255.0
  if alpha <= 0.05 {
    return (0.0, alpha)
  }
  let r = Double(pixels[idx]) / 255.0 / alpha
  let g = Double(pixels[idx + 1]) / 255.0 / alpha
  let b = Double(pixels[idx + 2]) / 255.0 / alpha
  let lum = min(1.0, max(0.0, 0.2126 * r + 0.7152 * g + 0.0722 * b))
  return (lum, alpha)
}

func sampleBorderStats(x1: Int, y1: Int, x2: Int, y2: Int, padX: Int, padY: Int) -> (
  lum: Double, alphaRatio: Double, avgAlpha: Double
) {
  let sx1 = max(0, x1 - padX)
  let sy1 = max(0, y1 - padY)
  let sx2 = min(width - 1, x2 + padX)
  let sy2 = min(height - 1, y2 + padY)
  var lumSum = 0.0
  var alphaSum = 0.0
  var opaqueCount = 0
  var totalCount = 0

  let stepX = max(1, (sx2 - sx1) / 30)
  let stepY = max(1, (sy2 - sy1) / 10)

  var x = sx1
  while x <= sx2 {
    for y in [sy1, sy2] {
      let s = pixelSample(x: x, y: y)
      totalCount += 1
      alphaSum += s.alpha
      if s.alpha > 0.2 {
        lumSum += s.lum
        opaqueCount += 1
      }
    }
    x += stepX
  }

  var y = sy1
  while y <= sy2 {
    for px in [sx1, sx2] {
      let s = pixelSample(x: px, y: y)
      totalCount += 1
      alphaSum += s.alpha
      if s.alpha > 0.2 {
        lumSum += s.lum
        opaqueCount += 1
      }
    }
    y += stepY
  }

  let lum = opaqueCount > 0 ? lumSum / Double(opaqueCount) : 0.0
  let alphaRatio = totalCount > 0 ? Double(opaqueCount) / Double(totalCount) : 0.0
  let avgAlpha = totalCount > 0 ? alphaSum / Double(totalCount) : 0.0
  return (
    (lum * 1000).rounded() / 1000,
    (alphaRatio * 1000).rounded() / 1000,
    (avgAlpha * 1000).rounded() / 1000
  )
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true

let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
do {
  try handler.perform([request])
} catch {
  fputs("Vision OCR failed: \(error)\n", stderr)
  exit(1)
}

var items: [[String: Any]] = []
for obs in request.results ?? [] {
  guard let top = obs.topCandidates(1).first else { continue }
  let bb = obs.boundingBox
  let x1 = Int((bb.origin.x * CGFloat(width)).rounded())
  let y1 = Int(((1.0 - bb.origin.y - bb.size.height) * CGFloat(height)).rounded())
  let x2 = Int(((bb.origin.x + bb.size.width) * CGFloat(width)).rounded())
  let y2 = Int(((1.0 - bb.origin.y) * CGFloat(height)).rounded())
  let tight = sampleBorderStats(x1: x1, y1: y1, x2: x2, y2: y2, padX: 8, padY: 8)
  let wide = sampleBorderStats(x1: x1, y1: y1, x2: x2, y2: y2, padX: 24, padY: 12)
  items.append([
    "text": top.string,
    "confidence": (Double(top.confidence) * 1000).rounded() / 1000,
    "bounds": [x1, y1, x2, y2],
    "bgLum": tight.lum,
    "wideBgLum": wide.lum,
    "alphaRatio": tight.alphaRatio,
    "avgAlpha": tight.avgAlpha,
  ])
}

items.sort {
  let a = ($0["bounds"] as! [Int])
  let b = ($1["bounds"] as! [Int])
  if abs(a[1] - b[1]) > 18 { return a[1] < b[1] }
  return a[0] < b[0]
}

let payload: [String: Any] = [
  "width": width,
  "height": height,
  "items": items,
]

let json = try JSONSerialization.data(withJSONObject: payload, options: [])
FileHandle.standardOutput.write(json)
FileHandle.standardOutput.write(Data([0x0A]))
