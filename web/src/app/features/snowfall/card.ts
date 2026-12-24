/** What the browser says of the graphics the window is drawn with. */
export type Graphics = { name: string; samples: number };

/** The names of graphics that are no card: the processor does all of it. */
const BY_PROCESSOR = /swiftshader|llvmpipe|softpipe|software|basic render/i;
/**
 * WebKit gives every page the same name. The processor's graphics there smooth
 * with this many samples at most, and cards for a desktop with more.
 */
const FEW_SAMPLES = 4;

/** Whether the window is drawn without a graphics card, by what `agent` said of it, if anything. */
export const lacksCard = (agent: string, said: Graphics | undefined): boolean => {
  // Firefox says nothing as well where the user forbids it.
  if (!said) return !/Firefox/.test(agent);
  if (BY_PROCESSOR.test(said.name)) return true;
  return /Linux.*AppleWebKit/.test(agent) && !/Chrom/.test(agent) && said.samples <= FEW_SAMPLES;
};

const ask = (): Graphics | undefined => {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) return undefined;
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const said = {
    name: String(gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)),
    samples: Number(gl.getParameter(gl.MAX_SAMPLES)),
  };
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return said;
};

let known: boolean | undefined;

/**
 * Whether this window is drawn without a graphics card. Snow that falls takes
 * whole processor cores there, in WebKit without the page noticing any of it.
 */
export const hasNoCard = (): boolean => {
  // Phones and Macs have one.
  known ??= !/Android|Mac OS X/.test(navigator.userAgent) && lacksCard(navigator.userAgent, ask());
  return known;
};
