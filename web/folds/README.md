# Folds

<a href="https://npmjs.com/package/folds">
        <img alt="Npm package" src="https://img.shields.io/npm/v/folds?label=folds&logo=npm&style=social"></a>

Folds is the design system made for Cinny matrix client.

## Local development

Execute the following commands to start a development server:

```
npm ci # Install all dependencies
npm run storybook # Serve a development version
```

To build the package:

```
npm run build # Build package into dist directory
```

### Icons

Dirac's icon paths are generated from stock glyphs and compositions of
[Phosphor Icons 2.1.1](https://www.npmjs.com/package/@phosphor-icons/core/v/2.1.1)
under the [MIT license](LICENSE-phosphor). The generator uses the original
`d` attributes from that package's 256-unit SVGs, vendored by weight and name
in `scripts/phosphor-2.1.1.json`. To adjust an icon, edit its mapping or
composition in `scripts/build-icons.py`.

With Python 3.12 in a virtual environment, regenerate the paths and the Folds
bundle from this directory:

```sh
python -m pip install -r scripts/icon-requirements.txt
python scripts/build-icons.py
npm run build
```

Use `python scripts/build-icons.py --check` to verify the generated source.
To refresh the vendored glyphs, unpack the package
(`npm pack @phosphor-icons/core@2.1.1`) and run
`python scripts/build-icons.py --vendor package/assets`; it keeps only the
glyphs the catalog uses. `upstream-icon-fingerprints.json` lists the drawings
of the original Folds catalog, which `web/tests/support/icons.test.mjs` keeps
out of the set.
