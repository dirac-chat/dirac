// The accounts and the people the settings' harness pages know.
import ada from '../fixtures/portraits/ada.svg';
import finn from '../fixtures/portraits/finn.svg';
import iris from '../fixtures/portraits/iris.svg';
import jun from '../fixtures/portraits/jun.svg';
import mika from '../fixtures/portraits/mika.svg';
import nova from '../fixtures/portraits/nova.svg';
import piet from '../fixtures/portraits/piet.svg';
import rho from '../fixtures/portraits/rho.svg';
import tomas from '../fixtures/portraits/tomas.svg';

export const MIKA = '@mika:harbor.example';
export const STUDIO = '@m.arai:lumen.example';
export const OWL = '@nightowl:sky.example';

export const ASTRO = '!astro:harbor.example';
export const FILM = '!film:harbor.example';
export const SKY = '!sky:harbor.example';
export const HARBOR = '!harbor:harbor.example';
export const BRIEFS = '!briefs:lumen.example';

const person = (userId: string, displayName: string, avatarUrl?: string) => ({
  userId,
  displayName,
  avatarUrl,
});
export const ME = person(MIKA, 'Mika Arai', mika);
export const FINN = person('@finn:harbor.example', 'Finn', finn);
export const IRIS = person('@iris:harbor.example', 'Iris Vale', iris);
export const NOVA = person('@nova:sky.example', 'Nova', nova);
export const PIET = person('@piet:harbor.example', 'Piet', piet);
export const RHO = person('@rho:sky.example', 'Rho', rho);
export const ADA = person('@ada:lumen.example', 'Ada', ada);
export const JUN = person('@jun:lumen.example', 'Jun Park', jun);
export const TOMAS = person('@tomas:sky.example', 'Tomas Rey', tomas);
