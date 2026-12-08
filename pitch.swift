// Captures one input channel of an audio device and prints its level and strongest frequencies as JSON.
// Usage: wing-pitch [device name] [input number] [seconds]
import Accelerate
import CoreAudio
import Foundation

let args = CommandLine.arguments
let want = args.count > 1 ? args[1] : "WING"
let chan = (args.count > 2 ? Int(args[2]) ?? 1 : 1) - 1
let seconds = min(10, max(1.5, args.count > 3 ? Double(args[3]) ?? 2 : 2))
func out(_ o: [String: Any]) -> Never {
  print(String(data: try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]), encoding: .utf8)!)
  exit(o["error"] == nil ? 0 : 1)
}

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
  var s: Unmanaged<CFString>? = nil
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  AudioObjectGetPropertyData(d, &a, 0, nil, &size, &s)
  return (s?.takeRetainedValue() as String?) ?? ""
}
func sampleRate(_ d: AudioDeviceID) -> Double {
  var a = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyNominalSampleRate, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var r: Float64 = 48000
  var size = UInt32(MemoryLayout<Float64>.size)
  AudioObjectGetPropertyData(d, &a, 0, nil, &size, &r)
  return r
}

guard let dev = devices().first(where: { name($0) == want }) else { out(["error": "No audio device named \(want) is connected to this Mac."]) }
var buf = [Float]()
buf.reserveCapacity(600_000)
var total = 0
var pid: AudioDeviceIOProcID?
let st = AudioDeviceCreateIOProcIDWithBlock(&pid, dev, nil) { _, inData, _, _, _ in
  let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))
  var ch = 0
  for b in abl {
    let n = Int(b.mNumberChannels)
    guard n > 0, let p = b.mData else { continue }
    if chan >= ch && chan < ch + n {
      let f = p.assumingMemoryBound(to: Float32.self)
      let count = Int(b.mDataByteSize) / 4 / n
      for i in 0..<count { buf.append(f[i * n + (chan - ch)]) }
    }
    ch += n
  }
  total = ch
}
guard st == noErr, let proc = pid else { out(["error": "Could not open \(want) (error \(st))."]) }
guard AudioDeviceStart(dev, proc) == noErr else { out(["error": "Could not start \(want)."]) }
Thread.sleep(forTimeInterval: seconds)
AudioDeviceStop(dev, proc)
AudioDeviceDestroyIOProcID(dev, proc)

if chan < 0 || chan >= total { out(["error": "\(want) has \(total) inputs; there is no input \(chan + 1)."]) }
let N = 65536
guard buf.count >= N else { out(["error": "Too little audio was captured."]) }
var x = Array(buf.suffix(N))
let peak = x.map { abs($0) }.max() ?? 0
if peak == 0 { out(["device": want, "input": chan + 1, "peak_dbfs": NSNull(), "note": "digital silence", "frequencies": [Any]()]) }
var win = [Float](repeating: 0, count: N)
vDSP_hann_window(&win, vDSP_Length(N), Int32(vDSP_HANN_NORM))
vDSP_vmul(x, 1, win, 1, &x, 1, vDSP_Length(N))
let log2n = vDSP_Length(16)
let setup = vDSP_create_fftsetup(log2n, FFTRadix(kFFTRadix2))!
var re = [Float](repeating: 0, count: N / 2), im = [Float](repeating: 0, count: N / 2), mag = [Float](repeating: 0, count: N / 2)
re.withUnsafeMutableBufferPointer { rp in
  im.withUnsafeMutableBufferPointer { ip in
    var sc = DSPSplitComplex(realp: rp.baseAddress!, imagp: ip.baseAddress!)
    x.withUnsafeBufferPointer { $0.baseAddress!.withMemoryRebound(to: DSPComplex.self, capacity: N / 2) { vDSP_ctoz($0, 2, &sc, 1, vDSP_Length(N / 2)) } }
    vDSP_fft_zrip(setup, &sc, 1, log2n, FFTDirection(FFT_FORWARD))
    vDSP_zvabs(&sc, 1, &mag, 1, vDSP_Length(N / 2))
  }
}
let sr = sampleRate(dev)
var peaks: [(Double, Float)] = []
for i in 3..<(N / 2 - 1) where mag[i] > mag[i - 1] && mag[i] >= mag[i + 1] { peaks.append((Double(i) * sr / Double(N), mag[i])) }
peaks.sort { $0.1 > $1.1 }
let top = peaks.first?.1 ?? 1
let names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
let r1 = { (v: Double) -> Double in (v * 10).rounded() / 10 }
var rows: [[String: Any]] = []
var shown: [Double] = []
for (f, m) in peaks where rows.count < 6 && !shown.contains(where: { abs($0 - f) < 5 }) {
  shown.append(f)
  let midi = 69 + 12 * log2(f / 440)
  let nearest = Int(midi.rounded())
  var row: [String: Any] = ["hz": r1(f), "relative_db": r1(Double(20 * log10(m / top))), "midi_note": r1(midi)]
  if nearest >= 0 && nearest <= 135 { row["nearest_note"] = "\(names[nearest % 12])\(nearest / 12 - 1)"; row["cents_off"] = Int(((midi - Double(nearest)) * 100).rounded()) }
  rows.append(row)
}
out(["device": want, "input": chan + 1, "peak_dbfs": r1(Double(20 * log10(peak))), "frequencies": rows])
