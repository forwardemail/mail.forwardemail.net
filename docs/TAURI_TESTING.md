# Testing the Desktop and Mobile Apps

Playwright drives browsers only, so the specs in `tests/e2e/` cover the web app. The apps are tested in their real WebView by two separate suites. Both use Vitest with the `webdriverio` client, and each README has the setup, build and run commands.

| Suite                                      | Runs                                            | Driver                                            | Workflows                                                                                                                                                                                                                   |
| ------------------------------------------ | ----------------------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`e2e-webview/`](../e2e-webview/README.md) | The desktop app: WKWebView, WebView2, WebKitGTK | `tauri-plugin-webdriver`, built into a test build | [`e2e-webview.yml`](../.github/workflows/e2e-webview.yml), also a gate of every release                                                                                                                                     |
| [`e2e-mobile/`](../e2e-mobile/README.md)   | The Android and iOS apps                        | Appium                                            | [`e2e-mobile-android.yml`](../.github/workflows/e2e-mobile-android.yml), [`e2e-mobile-ios.yml`](../.github/workflows/e2e-mobile-ios.yml), [`e2e-mobile-browserstack.yml`](../.github/workflows/e2e-mobile-browserstack.yml) |

## Related Documentation

- [DEVELOPMENT.md](./DEVELOPMENT.md): Development guide including E2E test commands
- [ARCHITECTURE.md](./ARCHITECTURE.md): Full architecture document
- [SECURITY.md](./SECURITY.md): Security hardening details
