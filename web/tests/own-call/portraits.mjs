// What a participant sends for the pictures of the call's screen, in place of
// a camera: an invented person before a wall; and for a shared screen, a chart.

export const PEOPLE = [
  'Wren',
  'Heron',
  'Magpie',
  'Finch',
  'Kestrel of the Northern Moors',
  'Plover',
  'Siskin',
  'Dunlin',
  'Robin',
  'Lark',
  'Teal',
  'Avocet',
];

const portrait = (index) => {
  const hue = (index * 67 + 200) % 360;
  const skin = ['#e8b998', '#8d5a3b', '#c98f68', '#f0cbb0', '#6f4630'][index % 5];
  const hair = ['#3b2a20', '#17120f', '#6b4a2f', '#a9834f', '#222'][index % 5];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="720" viewBox="-130 -70 860 645" preserveAspectRatio="xMidYMid slice">
  <defs><linearGradient id="w" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 30% 72%)"/><stop offset="1" stop-color="hsl(${hue} 26% 46%)"/></linearGradient></defs>
  <rect x="-400" y="-400" width="1400" height="1400" fill="url(#w)"/><rect x="${
    40 + ((index * 90) % 330)
  }" y="70" width="150" height="190" rx="6" fill="hsl(${hue + 40} 40% 84%)" opacity=".7"/>
  <path d="M95 1100V600c0-130 90-185 205-185s205 55 205 185v500z" fill="hsl(${
    (hue + 150) % 360
  } 38% 38%)"/><rect x="258" y="350" width="84" height="95" rx="38" fill="${skin}"/>
  <ellipse cx="300" cy="278" rx="92" ry="112" fill="${skin}"/><path d="M203 268c-8-92 42-128 97-128s106 34 97 128c-14-52-44-70-97-70s-84 20-97 70z" fill="${hair}"/>
  <circle cx="267" cy="280" r="8" fill="#222"/><circle cx="333" cy="280" r="8" fill="#222"/><path d="M268 328q32 24 64 0" stroke="#7a3b32" stroke-width="7" fill="none" stroke-linecap="round"/></svg>`;
};
const CHART = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720" font-family="sans-serif"><rect width="1280" height="720" fill="#fff"/><rect width="1280" height="64" fill="#24415f"/><text x="36" y="43" font-size="28" fill="#fff">Spring survey: nests by site</text><g font-size="24" fill="#333"><text x="60" y="150">Site</text><text x="60" y="230">North marsh</text><text x="60" y="310">Reed bed</text><text x="60" y="390">Old quarry</text><text x="60" y="470">Lower pond</text><text x="60" y="550">Long field</text></g><g fill="#3d7ab8"><rect x="260" y="202" width="820" height="40"/><rect x="260" y="282" width="610" height="40"/><rect x="260" y="362" width="350" height="40"/><rect x="260" y="442" width="700" height="40"/><rect x="260" y="522" width="230" height="40"/></g></svg>`;

/** An init script for every frame, with what `sends` gives. */
export const sendsPictures = ({ face, chart, speaks }) => {
  const devices = navigator.mediaDevices;
  if (!devices) return;
  const picture = (drawing, width, height) => {
    const canvas = document.createElement('canvas');
    Object.assign(canvas, { width, height });
    const pen = canvas.getContext('2d');
    const image = new Image();
    image.src = `data:image/svg+xml,${encodeURIComponent(drawing)}`;
    setInterval(() => image.complete && pen.drawImage(image, 0, 0, width, height), 100);
    return canvas.captureStream(10).getVideoTracks()[0];
  };
  const voice = () => {
    const audio = new AudioContext();
    const tone = audio.createOscillator();
    const beat = audio.createOscillator();
    const half = audio.createGain();
    const level = audio.createGain();
    const out = audio.createMediaStreamDestination();
    tone.frequency.value = 300;
    beat.frequency.value = 4;
    half.gain.value = speaks ? 0.15 : 0;
    level.gain.value = half.gain.value;
    beat.connect(half).connect(level.gain);
    tone.connect(level).connect(out);
    tone.start();
    beat.start();
    return out.stream.getAudioTracks()[0];
  };
  devices.getUserMedia = async ({ audio, video } = {}) =>
    new MediaStream([...(audio ? [voice()] : []), ...(video ? [picture(face, 960, 720)] : [])]);
  devices.getDisplayMedia = async () => new MediaStream([picture(chart, 1280, 720)]);
};

/** What the person at this place of PEOPLE sends. */
export const sends = (index, speaks = false) => ({ face: portrait(index), chart: CHART, speaks });
