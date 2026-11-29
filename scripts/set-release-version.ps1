param(
    [Parameter(Mandatory)]
    [ValidatePattern('^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$')]
    [string] $Version
)

$ErrorActionPreference = "Stop"
$conf = Get-Content src-tauri/tauri.conf.json -Raw | ConvertFrom-Json
$conf.version = $version
$conf | ConvertTo-Json -Depth 10 | Set-Content src-tauri/tauri.conf.json

$cargo = Get-Content src-tauri/Cargo.toml
$cargo = $cargo -replace '^version = ".*"$', "version = `"$version`""
$cargo | Set-Content src-tauri/Cargo.toml

npm version $version --no-git-tag-version --ignore-scripts --allow-same-version
if ($LASTEXITCODE -ne 0) { throw "Version sync failed with exit code $LASTEXITCODE" }

cargo update --workspace --manifest-path src-tauri/Cargo.toml
if ($LASTEXITCODE -ne 0) { throw "Version sync failed with exit code $LASTEXITCODE" }
python scripts/release_metadata.py
if ($LASTEXITCODE -ne 0) { throw "Version sync failed with exit code $LASTEXITCODE" }
