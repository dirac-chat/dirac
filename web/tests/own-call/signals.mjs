// The signals of the call experiment's test, in a browser: what each
// participant sends in place of a microphone and a camera, and what is
// recognized of the others after decoding. A tone of the sender's own that
// beats five times a second (a steady one would be taken for noise), and a
// bright bar that wanders over a picture of the sender's own color.
// `TestSignals.kt` of tauri-plugin-own-calls is the same for the phone.

export const SIGNALS = {
  phone: { tone: 700, color: 'blue' },
  first: { tone: 1100, color: 'red' },
  second: { tone: 1700, color: 'green' },
};

/**
 * An init script for every frame. `own` is the name in SIGNALS this browser
 * sends, and `level` how loud, of 1 (the iOS suite's is at -50 dB, as somebody may sit beside
 * the simulator). `window.__decoded` keeps, by `tone:<Hz>` and `picture:<color>`, the
 * times at which it was heard, or its bar seen to have moved, by the wall
 * clock.
 */
export const testSignals = ({ own, signals, level: loud = 0.24 }) => {
  const page = /** @type {any} */ (window);
  if (page.__decoded) return;
  const decoded = {};
  page.__decoded = decoded;
  const note = (what) => {
    decoded[what] ??= [];
    decoded[what].push(Date.now());
  };
  const colors = { blue: [30, 60, 200], red: [200, 40, 40], green: [30, 150, 40] };
  let context;
  const sound = () => {
    context ??= new AudioContext({ sampleRate: 48000 });
    context.resume().catch(() => {});
    return context;
  };

  const voice = () => {
    const audio = sound();
    const tone = audio.createOscillator();
    tone.frequency.value = signals[own].tone;
    const beat = audio.createOscillator();
    beat.type = 'square';
    beat.frequency.value = 5;
    const half = audio.createGain();
    half.gain.value = loud / 2;
    const level = audio.createGain();
    level.gain.value = loud / 2;
    beat.connect(half).connect(level.gain);
    const out = audio.createMediaStreamDestination();
    tone.connect(level).connect(out);
    tone.start();
    beat.start();
    return out.stream.getAudioTracks()[0];
  };
  const picture = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const draw = canvas.getContext('2d');
    const paint = () => {
      draw.fillStyle = `rgb(${colors[signals[own].color].join(',')})`;
      draw.fillRect(0, 0, 640, 360);
      draw.fillStyle = 'white';
      draw.fillRect(((Date.now() % 2000) * 640) / 2000, 0, 64, 360);
    };
    paint();
    setInterval(paint, 66);
    return canvas.captureStream(15).getVideoTracks()[0];
  };
  const devices = navigator.mediaDevices;
  if (devices) {
    devices.getUserMedia = async ({ audio, video } = {}) => {
      const tracks = [];
      if (audio) tracks.push(voice());
      if (video) tracks.push(picture());
      return new MediaStream(tracks);
    };
  }

  const listen = (track) => {
    const audio = sound();
    const ear = audio.createAnalyser();
    ear.fftSize = 2048;
    // Chromium gives Web Audio a remote sound only while an element plays it.
    const element = new Audio();
    element.muted = true;
    element.srcObject = new MediaStream([track]);
    element.play().catch(() => {});
    audio.createMediaStreamSource(element.srcObject).connect(ear);
    const block = new Float32Array(ear.fftSize);
    const before = new Float32Array(ear.fftSize);
    const timer = setInterval(() => {
      if (track.readyState === 'ended') {
        clearInterval(timer);
        element.srcObject = null;
        return;
      }
      ear.getFloatTimeDomainData(block);
      // Where the sound stands still the ear gives the same again: that is nothing heard now.
      if (block.every((value, i) => value === before[i])) return;
      before.set(block);
      const all = block.reduce((sum, value) => sum + value * value, 0);
      if (all / block.length < Math.min(1e-5, (loud * loud) / 16)) return;
      Object.values(signals).forEach(({ tone }) => {
        let re = 0;
        let im = 0;
        block.forEach((value, i) => {
          const angle = (2 * Math.PI * tone * i) / audio.sampleRate;
          re += value * Math.cos(angle);
          im += value * Math.sin(angle);
        });
        if ((2 * (re * re + im * im)) / block.length > 0.5 * all) note(`tone:${tone}`);
      });
    }, 40);
  };
  const watch = (track) => {
    const element = document.createElement('video');
    element.muted = true;
    element.autoplay = true;
    element.srcObject = new MediaStream([track]);
    element.play().catch(() => {});
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 9;
    const draw = canvas.getContext('2d', { willReadFrequently: true });
    let place = -1;
    const timer = setInterval(() => {
      if (track.readyState === 'ended') {
        clearInterval(timer);
        element.srcObject = null;
        return;
      }
      if (!element.videoWidth) return;
      draw.drawImage(element, 0, 0, 16, 9);
      const { data } = draw.getImageData(0, 4, 16, 1);
      const at = (column) => [...data.slice(column * 4, column * 4 + 3)];
      const light = Array.from({ length: 16 }, (_, column) => Math.min(...at(column)));
      const best = light.indexOf(Math.max(...light));
      if (light[best] < 120 || best === place) return;
      if (place >= 0) {
        // The color away from the bar.
        const [r, g, b] = at((best + 8) % 16);
        const most = Math.max(r, g, b);
        const color = most === r ? 'red' : most === g ? 'green' : 'blue';
        note(`picture:${color}`);
      }
      place = best;
    }, 40);
  };
  const Native = page.RTCPeerConnection;
  if (Native) {
    page.RTCPeerConnection = class extends Native {
      constructor(...given) {
        super(...given);
        this.addEventListener('track', ({ track }) =>
          track.kind === 'audio' ? listen(track) : watch(track)
        );
      }
    };
  }
};
