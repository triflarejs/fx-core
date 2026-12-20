# Template setup

Delete this file once the repository is configured.

## 1. Fill in the placeholders

| Placeholder       | Meaning                           | Example                                    |
| ----------------- | --------------------------------- | ------------------------------------------ |
| `{{title}}`       | Display name                      | `Triflare LibConsole`                      |
| `{{name}}`        | Package name, including its scope | `@triflare/libconsole`                     |
| `{{scope}}`       | Just the npm scope                | `@triflare`                                |
| `{{slug}}`        | Repository name                   | `libconsole`                               |
| `{{owner}}`       | GitHub owner or organisation      | `triflarejs`                               |
| `{{description}}` | One-line description              | `Your library for logs and prompts.`       |
| `{{repo_url}}`    | Repository URL, without `.git`    | `https://github.com/triflarejs/libconsole` |

Find the remaining ones with:

```sh
grep -rn '{{' --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist .
```

Then replace the placeholder export in `src/index.ts` and its test, and add the real `assets/icon.svg` if the README should show a logo.

## 2. Create the release channels

Continuous Delivery publishes from `latest`, `beta` and `alpha`, and `alpha` is where pull requests land, so make it the default branch:

```sh
git branch alpha
git branch beta
git push -u origin alpha beta
```

Set `latest` as the default branch in the repository settings.

## 3. Add the release token

Create a GitHub fine-grained personal access token for this repository with `Contents: Read and write`, `Issues: Read and write` and `Pull requests: Read and write`, then save it as the repository secret `RELEASE_TOKEN`. Continuous Delivery uses it to push tags and the version bump, and to create the release page; Promote uses it so its push triggers Continuous Delivery on the target channel. The default `GITHUB_TOKEN` cannot trigger another workflow run.

Continuous Delivery publishes to npm with Trusted Publishing (OpenID Connect), so no npm token is needed. npm only lets you add a trusted publisher to a package that already exists, so publish the first version by hand: run `npm login`, then `npm publish --access public`. Next, open the package settings on npmjs.com, go to **Trusted Publisher**, choose **GitHub Actions**, and enter the organization or user, the repository name and the workflow file `cd.yml`. Allow the **Publish** action (not only staging), because Continuous Delivery runs `npm publish` directly. Create the trusted publisher shortly before a release: an unused setup expires after two days.

## 4. Cut the first release

`package.json` starts at `0.0.0`, so the first release takes the version Semantic Release derives from the commit history (`feat:` becomes `1.0.0`). Commit with `feat: initialize {{slug}}` and push to `alpha` to publish `1.0.0-alpha.1`, then run **Promote** (alpha → beta → latest) to reach a stable release.
