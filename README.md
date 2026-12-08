# VSCode Septic

Repo for the VSCode Septic Extension with a monorepo structure.

## Development

Node is required for development and can be installed by using [node version manager](https://github.com/coreybutler/nvm-windows). After installation install node version 24 and select that version by running:

```bash
nvm install 24
nvm use 24
```

Nvm also installs npm.

[pnpm](https://pnpm.io/) is used as package manager for the project and manage the workspaces. To install:

```bash
npm install -g pnpm
```

After installing `pnpm` install all packages by running the following command in the root:

```bash
pnpm install
```

All packages can be built by running the following command from in the root:

```bash
pnpm -r build
```

[Septic](./packages/septic/) is a dependency for the [VSCode extension](./packages/extension/). A built package setup using workspace and project references is used to manage dependencies between the different packages in the workspace (some info can be found in the [TypeScript monorepo guide](https://monorepo.tools/typescript)).

Before developing the [septic](./packages/septic/) package, run the following command in a seperate termninal to ensure that the latest updates are included when running the extension:

```bash
pnpm dev
```

## Releases

Keep Release Please's `node-workspace` releases grouped. The extension bundles
the local library, so a library release can also bump the extension. One release
PR carries all pending version bumps, whether for one or both packages; the
packages still get separate tags and publish jobs. Before merging a grouped
release PR, check that each version changed in the release manifest also
changes that package's `package.json` and changelog.
