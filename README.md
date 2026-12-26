# image-recode

Two packages for pictures in the browser, in one repository.

| Package | What it does | Status |
| --- | --- | --- |
| [`image-recode`](packages/image-recode) | Convert images to WebP, JPEG or PNG in the browser and always get the format you asked for, Safari included. Resize, keep or drop metadata, React hooks. | [On npm](https://www.npmjs.com/package/image-recode) |
| [`edit-metadata`](packages/edit-metadata) | Read, change and remove the metadata of JPEG, PNG and WebP files without re-encoding them. Browser, worker and Node. | Not published yet |

`image-recode` carries the metadata code of `edit-metadata` inside it and depends on nothing; use `edit-metadata` when you need the metadata functions without the converter.

## Working on it

```sh
npm install
npm run lint
npm run typecheck
npm test
npm run size      # builds both packages; fails when image-recode outgrows its budget
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Both packages are under the [MIT licence](LICENSE).
