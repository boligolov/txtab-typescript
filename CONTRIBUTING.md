# Contributing

Bug reports and questions are as welcome as code: [open an issue](https://github.com/boligolov/txtab-typescript/issues). A small file that shows the problem helps most.

What the format means is decided in the [specification](https://github.com/boligolov/txtab). If you would like the format itself to change, open the issue there.

## Get the code

The tests use the files of the specification, so keep the two repositories side by side:

```sh
git clone https://github.com/boligolov/txtab texttables
git clone https://github.com/boligolov/txtab-typescript
cd txtab-typescript
```

If the specification is somewhere else, put its path in `TXTAB_SPEC`.

## Tests

```sh
npm install
npm test        # runs the sources, nothing has to be built
npm run check   # types
npm run build   # dist
```

## Vocabularies

The code is driven by the vocabularies of the specification: [core.json](https://txtab.dev/spec/core.json), [extensions.json](https://txtab.dev/spec/extensions.json) and [ddl.json](https://txtab.dev/spec/ddl.json). Copies of them, as modules, are in `src/data`. To take new versions when the specification changes:

```sh
scripts/fetch-spec.sh
powershell -ExecutionPolicy Bypass -File scripts/fetch-spec.ps1   # Windows
```
