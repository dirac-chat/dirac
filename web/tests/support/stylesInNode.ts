// Lets a unit test import a component that has styles: style sheets are empty,
// and the classes of `.css.ts` files are names without rules. Import it before
// the component, which then has to be imported with `await import(…)`.

import { registerHooks } from 'node:module';
import '@vanilla-extract/css/disableRuntimeStyles';
import { setFileScope } from '@vanilla-extract/css/fileScope';

registerHooks({
  load(url, context, nextLoad) {
    if (new URL(url).pathname.endsWith('.css'))
      return { format: 'module', source: 'export default {};', shortCircuit: true };
    return nextLoad(url, context);
  },
});
setFileScope('unit-test');
