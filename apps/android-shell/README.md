# Complete Works for Android

A small Android app that opens the live Complete Works site full screen in the phone's own Chrome engine (a Trusted Web Activity). Sign-in, jobs and money all stay on the server; the app itself stores no customer data and asks for no permissions. Chrome asks for the microphone or camera when a page needs it. It is online only: it makes no promise of offline work.

It is separate from `apps/mobile`, the synthetic Expo slice for M3, and isn't a pnpm package, so the JavaScript checks don't build it.

- **Package name:** `uk.co.completeworkshq.app`. It can't change after the first upload to Google Play.
- **Site it opens:** `cwHost` (default `pilot.completeworkshq.co.uk`). A new address needs a new release.
- **Links:** only `/sign-in` opens in the app. Customer links stay in the customer's browser.

## Build and check

Needs JDK 17 or later, Gradle 8.14 and the Android 36 SDK (`ANDROID_HOME`).

```sh
gradle :app:testReleaseUnitTest :app:lintRelease :app:bundleRelease \
  -PcwVersionCode=2 -PcwVersionName=1.0.1
```

Every upload needs a higher `cwVersionCode`. To sign, set `CW_UPLOAD_KEYSTORE` (path) and `CW_UPLOAD_PASSWORD`. The upload key is never kept in this repository.

## The site has to name the app

`apps/web/public/.well-known/assetlinks.json` lists the signing fingerprints the site trusts. Until the deployed site serves it, Android shows a browser address bar at the top of the app. It holds the upload key's fingerprint, which covers test installs. **After the first Play upload, add Google's own app-signing fingerprint** (Play Console, App integrity), or the store version will show the address bar.

`store/graphics/` holds the store icon, banner and screenshots. The screenshots are the real app in pilot mode with made-up jobs.
