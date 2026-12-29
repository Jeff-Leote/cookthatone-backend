-- ============================================================================
-- 99-fin.sql : fin commune des scripts de rattrapage (incluse par \ir).
-- COMMIT seulement si -v mode=reel ; ROLLBACK dans tous les autres cas.
-- ============================================================================
\if :est_reel
  COMMIT;
  \echo '>>> MODE RÉEL : transaction VALIDÉE (COMMIT).'
\else
  ROLLBACK;
  \echo '>>> MODE SIMULATION : transaction ANNULÉE (ROLLBACK). Rien n''a été enregistré.'
\endif
