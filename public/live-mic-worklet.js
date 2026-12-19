// Live mode's microphone tap (src/lib/live/audio.ts, startMic). Batches the
// 128-frame render quanta into ~1024-frame posts to the page.
//
// A file of its own, not a blob: URL: the desktop app's script policy has no
// blob:, so a blob module never loaded there and the mic fell back to a
// ScriptProcessorNode on the page's busy main thread. This loads as 'self'.
class HsLiveMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(1024);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) {
          this.port.postMessage(this.buf);
          this.buf = new Float32Array(1024);
          this.n = 0;
        }
      }
    }
    return true;
  }
}
// Must match WORKLET_NAME in audio.ts.
registerProcessor("hs-live-mic", HsLiveMic);
