// Caractères de contrôle (C0, DEL, C1), espaces de largeur nulle et contrôles de
// direction du texte : invisibles ou trompeurs à l'affichage. Testés par code
// plutôt que par expression régulière (la règle no-control-regex l'interdit).
export function isInvisibleOrControl(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x200b && code <= 0x200d) ||
    (code >= 0x202a && code <= 0x202e) ||
    code === 0x2060 ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}
