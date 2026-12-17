import { execFile } from "node:child_process"
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, expect, it } from "vitest"
import {
  defaultLocalSigningIdentity,
  inspectBundleSignature,
  isCdhashRequirement,
  nativeHelperBundles,
  parseCodesigningIdentities,
  resolveConfiguredSigningIdentity,
  signDesktopApplication,
} from "../../src/desktop/app-signing.ts"
import { ensureIsolatedTestSigningIdentity } from "./signing-fixture.ts"

const exec = promisify(execFile)
const darwin = it.skipIf(process.platform !== "darwin")
const roots: string[] = []

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})

const sampleSecurityOutput = `
Policy: Code Signing
  Matching identities
  1) 7A364238588B1AA92149CA5FF0CB2C123093174C "Yakitori Local Development" (CSSMERR_TP_NOT_TRUSTED)
  2) 10C44F2B5613F2D59182801985BFD66658A65792 "Other Dev Signing"
     2 identities found

  Valid identities only
  1) 10C44F2B5613F2D59182801985BFD66658A65792 "Other Dev Signing"
     1 valid identities found
`

it("parses and deduplicates keychain signing identities including untrusted local certificates", () => {
  expect(parseCodesigningIdentities(sampleSecurityOutput)).toEqual([
    {
      fingerprint: "7A364238588B1AA92149CA5FF0CB2C123093174C",
      name: defaultLocalSigningIdentity,
      failure: "(CSSMERR_TP_NOT_TRUSTED)",
    },
    {
      fingerprint: "10C44F2B5613F2D59182801985BFD66658A65792",
      name: "Other Dev Signing",
    },
  ])
})

it("resolves the configured signing identity without falling back to unrelated certificates or ad-hoc", () => {
  const identities = parseCodesigningIdentities(sampleSecurityOutput)
  expect(resolveConfiguredSigningIdentity(identities, {})).toEqual({
    kind: "certificate",
    fingerprint: "7A364238588B1AA92149CA5FF0CB2C123093174C",
    name: defaultLocalSigningIdentity,
    argument: "7A364238588B1AA92149CA5FF0CB2C123093174C",
  })
  expect(
    resolveConfiguredSigningIdentity(identities, {
      YAKITORI_CODESIGN_IDENTITY: "10c44f2b5613f2d59182801985bfd66658a65792",
    }),
  ).toEqual({
    kind: "certificate",
    fingerprint: "10C44F2B5613F2D59182801985BFD66658A65792",
    name: "Other Dev Signing",
    argument: "10C44F2B5613F2D59182801985BFD66658A65792",
  })
  expect(resolveConfiguredSigningIdentity([], { CI: "true" })).toEqual({
    kind: "adhoc",
    argument: "-",
  })
  expect(
    resolveConfiguredSigningIdentity([], { YAKITORI_CODESIGN_IDENTITY: "-" }),
  ).toEqual({
    kind: "adhoc",
    argument: "-",
  })
  expect(() =>
    resolveConfiguredSigningIdentity(
      identities.filter((entry) => entry.name !== defaultLocalSigningIdentity),
      {},
    ),
  ).toThrow("pnpm setup:computer-signing")
  expect(() =>
    resolveConfiguredSigningIdentity(
      [
        {
          fingerprint: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          name: defaultLocalSigningIdentity,
        },
        {
          fingerprint: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
          name: defaultLocalSigningIdentity,
        },
      ],
      {},
    ),
  ).toThrow("Multiple signing identities")
  expect(() =>
    resolveConfiguredSigningIdentity(
      [
        {
          fingerprint: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          name: defaultLocalSigningIdentity,
          failure: "(CSSMERR_TP_CERT_EXPIRED)",
        },
      ],
      {},
    ),
  ).toThrow("unusable: (CSSMERR_TP_CERT_EXPIRED)")
  expect(() =>
    resolveConfiguredSigningIdentity(identities, {
      YAKITORI_CODESIGN_IDENTITY: "   ",
    }),
  ).toThrow("must not be empty")
})

async function createBundle(
  path: string,
  identifier: string,
  executable: string,
): Promise<void> {
  await mkdir(join(path, "Contents/MacOS"), { recursive: true })
  await copyFile("/usr/bin/true", join(path, "Contents/MacOS", executable))
  await writeFile(
    join(path, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${identifier}</string><key>CFBundleExecutable</key><string>${executable}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  )
}

darwin(
  "signs Yakitori.app with a local certificate without enabling Hardened Runtime or cdhash DR",
  async () => {
    const fingerprint = await ensureIsolatedTestSigningIdentity()
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "yakitori-app-signing-")),
    )
    roots.push(root)
    const appPath = join(root, "Yakitori.app")
    await createBundle(appPath, "com.yakitori.app", "Yakitori")
    await createBundle(
      join(appPath, "Contents/Frameworks/Test Helper.app"),
      "com.yakitori.helper",
      "helper",
    )
    for (const [kind, relativePath] of Object.entries(nativeHelperBundles)) {
      const helperPath = join(appPath, relativePath)
      await createBundle(helperPath, `com.yakitori.${kind}`, `yakitori-${kind}`)
      await exec("/usr/bin/codesign", [
        "--force",
        "--sign",
        fingerprint,
        "--timestamp=none",
        "--identifier",
        `com.yakitori.${kind}`,
        helperPath,
      ])
    }

    await signDesktopApplication(appPath, fingerprint)

    const signature = await inspectBundleSignature(appPath)
    expect(signature.certificateFingerprint).toBe(fingerprint)
    expect(isCdhashRequirement(signature.designatedRequirement)).toBe(false)
    const details = await exec("/usr/bin/codesign", ["-dv", appPath])
    const info = `${details.stdout}\n${details.stderr}`
    expect(info).not.toContain("flags=0x10000(runtime)")

    // A helper signed ad-hoc must be rejected when sealing with a certificate identity.
    await exec("/usr/bin/codesign", [
      "--force",
      "--sign",
      "-",
      "--identifier",
      "com.yakitori.computer",
      join(appPath, nativeHelperBundles.computer),
    ])
    await expect(
      signDesktopApplication(appPath, fingerprint),
    ).rejects.toThrow("Application signing failed")
  },
  30_000,
)
