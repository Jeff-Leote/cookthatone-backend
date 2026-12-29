# executer-production.ps1 : rattrapage #130 / #83 sur la base Supabase de production.
#
# Ce que fait ce script, dans l'ordre, et s'arrete a la premiere erreur :
#   0. sauvegarde complete (pg_dump) dans C:\Sauvegardes\cookthatone, puis demande de confirmation
#   1. photographie des totaux AVANT (capturer-totaux.sql)
#   2. 130-decoder-les-entites.sql              (mode reel)
#   3. 83-majuscules-et-espaces.sql             (mode reel)
#   4. 83-convertir-unite-ingredient.sql        (mode reel ; seulement si -IngredientConversion est fourni)
#   5. 83-fusion-des-doublons.sql               (mode reel, avec le fichier de decisions)
#   6. verifier.sql avec la photographie d'avant
#
# Usage :
#   powershell -NoProfile -ExecutionPolicy Bypass -File executer-production.ps1 `
#     -Decisions <fichier CSV de decisions> [-IngredientConversion <id> -De PIECE -Vers CL -Facteur 20] `
#     [-EcartsAttendus <N>]
# Le fichier de decisions et les identifiants restent hors du depot.
#
# La chaine de connexion est saisie en MASQUE : elle n'est ni affichee ni ecrite.
# Le journal (comptes et identifiants seulement, aucun texte d'utilisateur) est ecrit dans
# C:\Sauvegardes\cookthatone\rattrapage-<date>.log
#
# Chaque script est une transaction : en cas d'erreur, il annule ses propres changements.

param(
  [Parameter(Mandatory = $true)][string]$Decisions,
  [string]$IngredientConversion = '',
  [string]$De = 'PIECE',
  [string]$Vers = 'CL',
  [string]$Facteur = '',
  [int]$EcartsAttendus = 0
)

$ErrorActionPreference = 'Continue'
$rat = Split-Path -Parent $MyInvocation.MyCommand.Path
$dest = 'C:\Sauvegardes\cookthatone'
$horodatage = Get-Date -Format 'yyyy-MM-dd-HHmm'
$log = Join-Path $dest "rattrapage-$horodatage.log"
if (-not (Test-Path $Decisions)) { Write-Host "Fichier de decisions introuvable : $Decisions"; exit 1 }
if ($IngredientConversion -and -not $Facteur) { Write-Host 'Facteur obligatoire avec -IngredientConversion.'; exit 1 }
New-Item -ItemType Directory -Force $dest | Out-Null
Copy-Item $Decisions (Join-Path $dest 'decisions-run.csv') -Force

$saisie = Read-Host "Chaine de connexion Supabase (saisie masquee)" -AsSecureString
$env:SUPABASE_DB_URL = [System.Net.NetworkCredential]::new('', $saisie).Password
$env:FICHIER = "cookthatone-avant-rattrapage-$horodatage.dump"

function Lancer([string]$titre, [string]$commande) {
  Write-Host ""
  Write-Host "=== $titre"
  "=== $titre" | Out-File -Append -Encoding utf8 $log
  $sortie = docker run --rm -e SUPABASE_DB_URL -e FICHIER -v "${rat}:/rat:ro" -v "${dest}:/backup" -w /rat postgres:17-alpine sh -c $commande 2>&1
  $code = $LASTEXITCODE
  $sortie | Out-File -Append -Encoding utf8 $log
  $sortie | ForEach-Object { Write-Host $_ }
  if ($code -ne 0) {
    Write-Host ""
    Write-Host ">>> ECHEC a l'etape : $titre (code $code). ARRET. Rien d'autre n'a ete lance."
    Remove-Item Env:SUPABASE_DB_URL -ErrorAction SilentlyContinue
    exit 1
  }
}

# 0. Sauvegarde
Lancer '0. Sauvegarde complete avant rattrapage' 'pg_dump $SUPABASE_DB_URL -Fc --schema=public --extension=btree_gist --no-owner --no-privileges -f /backup/$FICHIER'
$fichier = Get-Item (Join-Path $dest $env:FICHIER)
Write-Host ""
Write-Host "Sauvegarde : $($fichier.Name) ($($fichier.Length) octets)"
if ($fichier.Length -lt 20000) { Write-Host 'Fichier anormalement petit : ARRET.'; exit 1 }
$reponse = Read-Host "Taper OUI pour lancer les modifications en production (autre chose = arret)"
if ($reponse -ne 'OUI') { Write-Host 'Arret demande. Rien n''a ete modifie.'; Remove-Item Env:SUPABASE_DB_URL; exit 0 }

# 1. Photographie d'avant
Lancer '1. Photographie des totaux avant' 'psql $SUPABASE_DB_URL -v ON_ERROR_STOP=1 -f capturer-totaux.sql > /backup/totaux-avant.csv'

# 2 a 5. Les quatre scripts, en mode reel
Lancer '2. #130 entites HTML (reel)' 'psql $SUPABASE_DB_URL -v ON_ERROR_STOP=1 -v mode=reel -f 130-decoder-les-entites.sql'
Lancer '3. #83 majuscules et espaces (reel)' 'psql $SUPABASE_DB_URL -v ON_ERROR_STOP=1 -v mode=reel -f 83-majuscules-et-espaces.sql'
if ($IngredientConversion) {
  Lancer "4. #83 conversion d'unite ($De vers $Vers, facteur $Facteur) (reel)" "psql `$SUPABASE_DB_URL -v ON_ERROR_STOP=1 -v mode=reel -v ingredient=$IngredientConversion -v de=$De -v vers=$Vers -v facteur=$Facteur -f 83-convertir-unite-ingredient.sql"
}
Lancer '5. #83 fusion des doublons (reel)' 'psql $SUPABASE_DB_URL -v ON_ERROR_STOP=1 -v mode=reel -v decisions=1 -v lignes_non_sommables=garder_gardien -f 83-fusion-des-doublons.sql < /backup/decisions-run.csv'

# 6. Verification
Lancer '6. Verification des invariants' "psql `$SUPABASE_DB_URL -v ON_ERROR_STOP=1 -v reference=1 -v ecarts_attendus=$EcartsAttendus -f verifier.sql < /backup/totaux-avant.csv"

Remove-Item Env:SUPABASE_DB_URL -ErrorAction SilentlyContinue
Remove-Item Env:FICHIER -ErrorAction SilentlyContinue
Remove-Variable saisie -ErrorAction SilentlyContinue
Write-Host ""
Write-Host ">>> TERMINE. Journal : $log"
