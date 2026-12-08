# Aplicar la migración de cierre de retractos en producción

La migración `20261208212611_close_coach_billing_withdrawal.sql` habilita el cierre administrativo de retractos aprobados. Guarda la referencia del reembolso y la fecha de fin de acceso para la suscripción cerrada. El administrador confirma el reembolso y la cancelación en ONVO antes de cerrar el caso en Zummith.

## Preparar y ensayar únicamente esta migración

1. Trabajá desde la raíz de un checkout limpio de `origin/main` en `coachfitflow`. Usá Supabase CLI v3 con acceso al proyecto de producción `bzhqprxolseyxuuwodqs`.
2. Consultá qué migraciones están aplicadas en producción. Si aparece `20261208212611`, pasá a la verificación. Para los demás casos, creá un directorio temporal y guardá ahí la lista de versiones aplicadas como `applied-versions.txt`, con una versión por línea y sin encabezado.

```sql
select version from supabase_migrations.schema_migrations order by version;
```

```sh
release_dir=$(mktemp -d)
mkdir -p "$release_dir/supabase/migrations"
cat > "$release_dir/supabase/config.toml" <<'EOF'
project_id = "zummith-retracto-release"

[db]
major_version = 17

[db.migrations]
enabled = true

[db.seed]
enabled = false
EOF
```

3. Copiá al directorio temporal los archivos del repositorio que corresponden a las versiones ya aplicadas. Si falta algún archivo, detené el ensayo y reportá la versión. Después agregá solo la migración de retractos. Quitá `begin;` y `commit;` de esa copia temporal porque la CLI ejecuta la migración en una transacción.

```sh
(
  set -eu
  test -s "$release_dir/applied-versions.txt"
  while IFS= read -r version; do
    file=$(find supabase/migrations -maxdepth 1 -name "${version}_*.sql")
    if [ ! -f "$file" ]; then
      printf 'Archivo de migración ausente o ambiguo para %s\n' "$version" >&2
      exit 1
    fi
    cp "$file" "$release_dir/supabase/migrations/"
  done < "$release_dir/applied-versions.txt"

  migration=20261208212611_close_coach_billing_withdrawal.sql
  source_sql="supabase/migrations/$migration"
  test "$(head -n 1 "$source_sql")" = 'begin;'
  test "$(tail -n 1 "$source_sql")" = 'commit;'
  sed -e '1d' -e '$d' "$source_sql" > "$release_dir/supabase/migrations/$migration"

  supabase db push --remote=bzhqprxolseyxuuwodqs --workdir "$release_dir" --skip-vault --dry-run
)
```

4. Si el ensayo lista exactamente `20261208212611_close_coach_billing_withdrawal.sql`, aplicala con el comando siguiente. Si lista otra migración o hay una diferencia de historial, reportá la salida antes de aplicar cambios.

```sh
supabase db push --remote=bzhqprxolseyxuuwodqs --workdir "$release_dir" --skip-vault
```

## Verificar en producción

Ejecutá estas consultas de solo lectura en el proyecto `bzhqprxolseyxuuwodqs` y reportá sus resultados.

```sql
select version
from supabase_migrations.schema_migrations
where version = '20261208212611';

select
  to_regprocedure('public.close_coach_billing_withdrawal(uuid,text,boolean)') as rpc,
  has_function_privilege('authenticated', 'public.close_coach_billing_withdrawal(uuid,text,boolean)', 'EXECUTE') as authenticated_can_call,
  has_function_privilege('anon', 'public.close_coach_billing_withdrawal(uuid,text,boolean)', 'EXECUTE') as anon_can_call;

select tgname
from pg_trigger
where tgrelid = 'public.coach_billing_accounts'::regclass
  and tgname = 'protect_closed_withdrawal_account' and tgenabled <> 'D';
```

La primera consulta debe devolver la versión indicada, la segunda la función con `true` para `authenticated` y `false` para `anon`, y la tercera el trigger habilitado. La función comprueba internamente que la cuenta sea administradora. La verificación se hace con el catálogo, sin cerrar un caso real.

## Para la publicación de la aplicación

Después de verificar la migración, exportá el catálogo real con [release-backend-metadata.sql](../scripts/contracts/release-backend-metadata.sql) y actualizá [deployed-backend-contract.json](../scripts/contracts/deployed-backend-contract.json) siguiendo la [guía de producción](PRODUCTION_DEPLOYMENT.md#catálogo-y-compilación). `npm run build:release` valida que la nueva función aparezca en ese catálogo.

En la publicación coordinada, desplegá `coach-billing` y `coach-billing-webhook` desde el mismo commit porque comparten código. Conservá la verificación JWT para `coach-billing` y la firma de ONVO para `coach-billing-webhook`. Publicá después la interfaz en el sitio de `zummith.com`.
