<div align="center">

<!-- Drop an `assets/icon.svg` into the repository and uncomment the line below. -->
<!-- <p><img src="./assets/icon.svg" alt="{{title}}" width="96" height="96"></p> -->

# {{title}}

![](https://img.shields.io/github/v/release/{{owner}}/{{slug}})
![](https://img.shields.io/github/issues/{{owner}}/{{slug}})
![](https://img.shields.io/github/issues-pr/{{owner}}/{{slug}})
![](https://github.com/{{owner}}/{{slug}}/actions/workflows/ci.yml/badge.svg)

_{{description}}_

</div>

## Why

<!-- Two or three sentences: the problem, who has it, and what this package changes for them. -->

## Features

- **Feature:** What it gives the reader, in one line.
- **Feature:** What it gives the reader, in one line.
- **Feature:** What it gives the reader, in one line.

## Install

```sh
npm install {{name}}
```

## Usage

```ts
import { greet } from '{{name}}';

console.log(greet('world'));
```

## Compatibility

| Runtime  | Supported     |
| -------- | ------------- |
| Node.js  | v26.13+       |
| Deno     | Not supported |
| Bun      | Not supported |
| CommonJS | Not supported |

The package is ESM only. Types ship with the package.

## Part of Triflare

{{title}} is part of [Triflare](https://github.com/triflarejs), building TypeScript tools for developers. See the [other products](https://github.com/triflarejs).

## Contributing

1. Fork and clone the repo
2. Install dependencies and run the checks:

   ```sh
   npm install
   npm run check   # lint, format and types
   npm test        # unit tests
   ```

3. Open a pull request against `alpha`
