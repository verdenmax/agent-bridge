# From the repository root on a Windows x64 GitHub runner, PowerShell 7.4+.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
rustup toolchain install 1.96.0 --profile minimal
cargo +1.96.0 build --locked --release
cargo +1.96.0 test --locked --release

$zip = 'AgentBridge-Windows-x64.zip'
New-Item -ItemType Directory -Force dist/native | Out-Null
Copy-Item target/release/agent-bridge.exe dist/native/AgentBridge.exe
Copy-Item docs/releases/desktop.md dist/native/
Compress-Archive -Path dist/native/* -DestinationPath $zip -Force
Expand-Archive $zip dist/probe -Force
$env:BRIDGE_BIN = (Resolve-Path dist/probe/AgentBridge.exe).Path

# Use a pinned official Windows CLI. Only the model endpoint is simulated.
$lab = Join-Path $env:RUNNER_TEMP native-codex
New-Item -ItemType Directory -Force $lab | Out-Null
$file = Join-Path $lab codex.tar.gz
$url = 'https://github.com/openai/codex/releases/download/rust-v0.177.4/codex-package-x86_64-pc-windows-msvc.tar.gz'
curl.exe --fail --silent --show-error --location --retry 3 -o $file $url
if ((Get-FileHash $file -Algorithm SHA256).Hash -ne '16e5d6075f1df947e1df994eef322f18b5fadba095ea61ad60b70d4553c8526a') {
    throw 'Unexpected Windows Codex archive checksum'
}
tar.exe -xzf $file -C $lab
$cli = Get-ChildItem $lab -Recurse -File -Filter codex.exe | Select-Object -First 1
if (!$cli) { throw 'Missing native Codex executable' }
$env:PATH = $cli.Directory.FullName + ';' + $env:PATH
codex.exe --version
python -m pip install --disable-pip-version-check aiohttp==3.13.3
python -Bu tests/windows_native.py
Get-FileHash $zip -Algorithm SHA256
