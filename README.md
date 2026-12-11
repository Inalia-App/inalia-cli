# Inalia CLI

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]

The official CLI for [Inalia](https://inalia.app), to use and set up [slidev-addon-inalia](https://github.com/Inalia-App/slidev-addon-inalia).

## Setup

With Node.js 22.19 or newer, run this command in your Slidev project:

```sh
npx inalia slidev setup
```

The CLI signs you in, lets you choose a talk, installs `slidev-addon-inalia`, and configures your deck. Then run your usual Slidev development command to start presenting.

To connect an already-installed deck to a different talk:

```sh
npx inalia talk select
```

Restart Slidev after changing the selected talk.

## Official Documentation

Documentation for Inalia CLI can be found on the [official documentation site](https://inalia.app/docs/slidev/getting-started).

## License

Published under the [MIT](./LICENSE) license.

[npm-version-src]: https://img.shields.io/npm/v/inalia?style=flat&colorA=18181B&colorB=ad46ff
[npm-version-href]: https://npmjs.com/package/inalia
[npm-downloads-src]: https://img.shields.io/npm/dm/inalia?style=flat&colorA=18181B&colorB=ad46ff
[npm-downloads-href]: https://npmjs.com/package/inalia
