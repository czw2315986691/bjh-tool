param(
  [Parameter(Mandatory=$true)][ValidateSet('protect','unprotect')][string]$Action,
  [Parameter(Mandatory=$true)][string]$In,
  [Parameter(Mandatory=$true)][string]$Out
)

# 用 Windows DPAPI 加密：密钥绑定当前 Windows 用户与这台机器。
# 文件被拷到别的机器/别的用户下，解不开，等价于一堆随机字节。
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$bytes = [System.IO.File]::ReadAllBytes($In)
if ($Action -eq 'protect') {
  $res = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')
} else {
  $res = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, 'CurrentUser')
}
[System.IO.File]::WriteAllBytes($Out, $res)
