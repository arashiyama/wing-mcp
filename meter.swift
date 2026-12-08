// Measures the level of every input channel of an audio device and prints JSON.
// Usage: wing-meter [device name] [seconds]
import CoreAudio
import Foundation

let want = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "WING"
let seconds = min(10, max(0.2, CommandLine.arguments.count > 2 ? Double(CommandLine.arguments[2]) ?? 2 : 2))
func fail(_ m: String) -> Never { print("{\"error\":\"\(m)\"}"); exit(1) }
func devices() -> [AudioDeviceID] {
  var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size)
  var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &ids)
  return ids
}
func name(_ d: AudioDeviceID) -> String {
  var a = AudioObjectPropertyAddress(mSelector: kAudioObjectPropertyName, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var s: Unmanaged<CFString>? = nil; var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  AudioObjectGetPropertyData(d, &a, 0, nil, &size, &s)
  return (s?.takeRetainedValue() as String?) ?? ""
}
guard let dev = devices().first(where: { name($0) == want }) else { fail("No audio device named \(want) is connected to this Mac.") }
var peaks = [Float](repeating: 0, count: 256)
var sums = [Double](repeating: 0, count: 256)
var chans = 0, frames = 0
var procID: AudioDeviceIOProcID?
let st = AudioDeviceCreateIOProcIDWithBlock(&procID, dev, nil) { _, inData, _, _, _ in
  let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))
  var ch = 0
  for b in abl {
    let n = Int(b.mNumberChannels); guard n > 0, let p = b.mData else { continue }
    let count = Int(b.mDataByteSize) / 4 / n
    let f = p.assumingMemoryBound(to: Float32.self)
    for i in 0..<count { for c in 0..<n where ch + c < 256 { let s = f[i * n + c]; let v = abs(s); if v > peaks[ch + c] { peaks[ch + c] = v }; sums[ch + c] += Double(s) * Double(s) } }
    if ch == 0 { frames += count }
    ch += n
  }
  chans = ch
}
guard st == noErr, let pid = procID else { fail("Could not open \(want) (error \(st)).") }
guard AudioDeviceStart(dev, pid) == noErr else { fail("Could not start \(want).") }
Thread.sleep(forTimeInterval: seconds)
AudioDeviceStop(dev, pid); AudioDeviceDestroyIOProcID(dev, pid)
let db = { (x: Double) -> Double in (20 * log10(x) * 10).rounded() / 10 }
var rows: [String] = []
for c in 0..<chans where peaks[c] > 0 {
  let rms = (sums[c] / Double(max(frames, 1))).squareRoot()
  rows.append("{\"input\":\(c + 1),\"peak_dbfs\":\(db(Double(peaks[c]))),\"rms_dbfs\":\(db(max(rms, 1e-10)))}")
}
print("{\"device\":\"\(want)\",\"channels\":\(chans),\"seconds\":\(seconds),\"levels\":[\(rows.joined(separator: ","))]}")
