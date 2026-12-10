# Publicar la programación de Pro con ONVO Live

Esta publicación permite que una persona con Pro manual vigente autorice su suscripción mensual por adelantado. El primer intento se programa para las 00:00 de Costa Rica del día siguiente a la fecha pagada. Si el último día pagado es el 30 de diciembre, la fecha de inicio es el 31 de diciembre a las 00:00 (`06:00 UTC`). ONVO activa las programaciones en una revisión que puede tardar hasta unas tres horas desde el inicio previsto. [Programaciones de ONVO](https://docs.onvopay.com/payments/subscription-schedules#cómo-funciona)

## 1. Preparar la publicación

- Al integrar el PR en `main`, incluí `[skip netlify]` en el mensaje del commit de integración para publicar el frontend en el paso 3. Usá un checkout limpio de ese commit de `origin/main`. Registrá el commit, las versiones vigentes de las funciones y el ID del despliegue actual en Netlify. Confirmá que el proyecto Supabase sea `bzhqprxolseyxuuwodqs` y el sitio de Netlify sea el que sirve `zummith.com`. [Publicación en Netlify](PRODUCTION_DEPLOYMENT.md#netlify)
- Dejá `COACH_BILLING_LIVE_SCHEDULES_ENABLED=false` o sin definir durante la publicación. Conservá `COACH_BILLING_MODE=onvo_live`, `COACH_BILLING_LIVE_ENABLED=true`, las invitaciones actuales y los orígenes HTTPS autorizados. Las llaves privadas y el secreto de firma se administran en Supabase.

### Verificaciones completadas

- Soporte de ONVO confirmó que `POST /v1/payment-methods` tokeniza y verifica la tarjeta. Los datos inválidos o un rechazo del emisor devuelven HTTP `400` y el método no se crea. La mensualidad de USD 18.15 se cobra a partir de la fecha programada. ONVO ofreció consultar si el emisor puede mostrar una retención o verificación temporal y qué importe y plazo tendría. El formulario informa la fecha del primer cobro de la suscripción. [Registro de métodos de pago en ONVO](https://docs.onvopay.com/api/crear-un-metodo-de-pago)
- El 9 de diciembre de 2026 a las 12:32, hora de Costa Rica, ONVO Test envió `subscription_schedule.activated` al webhook firmado y recibió HTTP `200` en el primer intento. Zummith concilió la factura de prueba de USD 18.15 en Supabase local y extendió Pro hasta el 9 de enero de 2027 sin que la cuenta volviera a abrir la app. [Entrega de ONVO Test](https://onvopay.com/developers/webhook-endpoints/wh_y7sa7g1hkg5n1me263j6doe8/deliveries/whd_gcghr5qgj5tbf4xvymyj0x4o) · [Facturación local](BILLING_LOCAL.md#signed-subscription-webhook)

## 2. Aplicar las migraciones en Supabase

Consultá el historial y verificá que las migraciones base de facturación Live, webhooks firmados y cierre de retractos ya estén registradas. Si falta una, compará primero la versión desplegada con las guías del repositorio. [Facturación de producción](BILLING_LOCAL.md#validación-de-publicación) · [Cierre de retractos](RETRACTO_PRODUCCION.md)

```sql
select version
from supabase_migrations.schema_migrations
order by version;
```

Aplicá solo las versiones pendientes de esta lista, en orden. La primera agrega las columnas y el índice de programación. La segunda admite `onvo_live` en la restricción existente de esas columnas.

1. [`20261209164915_schedule_onvo_test_subscription.sql`](../../supabase/migrations/20261209164915_schedule_onvo_test_subscription.sql)
2. [`20261209180106_enable_onvo_live_subscription_schedules.sql`](../../supabase/migrations/20261209180106_enable_onvo_live_subscription_schedules.sql)

Usá Supabase CLI v3 y ejecutá el primer bloque desde la raíz del checkout. Guardá el resultado de la consulta anterior en `$onvo_release_dir/applied-versions.txt`, con una versión por línea y sin encabezado, antes de ejecutar el segundo bloque. La copia temporal incluye el historial aplicado y las dos versiones de esta publicación. Se quitan los delimitadores de transacción únicamente de las copias temporales pendientes, porque la CLI ejecuta cada migración en una transacción. [Referencia de Supabase CLI](https://supabase.com/docs/reference/cli/supabase-db-push)

```sh
onvo_release_dir=$(mktemp -d)
mkdir -p "$onvo_release_dir/supabase/migrations"
cat > "$onvo_release_dir/supabase/config.toml" <<'EOF'
project_id = "zummith-onvo-schedule-release"

[db]
major_version = 17

[db.migrations]
enabled = true

[db.seed]
enabled = false
EOF
```

```sh
(
  set -eu
  test -s "$onvo_release_dir/applied-versions.txt"
  while IFS= read -r version; do
    file=$(find supabase/migrations -maxdepth 1 -name "${version}_*.sql")
    if [ ! -f "$file" ]; then
      printf 'Archivo de migración ausente o ambiguo para %s\n' "$version" >&2
      exit 1
    fi
    cp "$file" "$onvo_release_dir/supabase/migrations/"
  done < "$onvo_release_dir/applied-versions.txt"

  for migration in \
    20261209164915_schedule_onvo_test_subscription.sql \
    20261209180106_enable_onvo_live_subscription_schedules.sql
  do
    if ! grep -qx "${migration%%_*}" "$onvo_release_dir/applied-versions.txt"; then
      source_sql="supabase/migrations/$migration"
      test "$(head -n 1 "$source_sql")" = 'begin;'
      test "$(tail -n 1 "$source_sql")" = 'commit;'
      sed -e '1d' -e '$d' "$source_sql" > "$onvo_release_dir/supabase/migrations/$migration"
    fi
  done

  supabase db push --remote=bzhqprxolseyxuuwodqs --workdir "$onvo_release_dir" --skip-vault --dry-run
)
```

Si el ensayo lista exactamente las versiones pendientes indicadas arriba, aplicá el mismo comando sin `--dry-run`. Si ambas ya figuran en el historial, pasá a la verificación. Si aparece otra migración o una discrepancia de historial, verificá la causa antes de aplicar.

```sh
supabase db push --remote=bzhqprxolseyxuuwodqs --workdir "$onvo_release_dir" --skip-vault
```

Verificá por consulta que ambas versiones estén registradas, que la restricción permita `onvo_test` y `onvo_live` con datos de programación completos, y que el índice siga siendo único.

```sql
select version
from supabase_migrations.schema_migrations
where version in ('20261209164915', '20261209180106')
order by version;

select pg_get_constraintdef(oid) as schedule_constraint
from pg_constraint
where conrelid = 'public.coach_billing_accounts'::regclass
  and conname = 'coach_billing_accounts_onvo_schedule_check';

select indexdef
from pg_indexes
where schemaname = 'public'
  and tablename = 'coach_billing_accounts'
  and indexname = 'coach_billing_accounts_onvo_schedule_idx';
```

## 3. Publicar las funciones, el webhook y Angular

1. Desde la raíz del mismo commit, desplegá las dos funciones. Conservá la verificación JWT de `coach-billing`. `coach-billing-webhook` recibe peticiones directas de ONVO y comprueba la firma del cuerpo. [Referencia de Edge Functions](https://supabase.com/docs/reference/cli/supabase-functions-deploy)

   ```sh
   supabase functions deploy coach-billing --remote=bzhqprxolseyxuuwodqs
   supabase functions deploy coach-billing-webhook --remote=bzhqprxolseyxuuwodqs --no-verify-jwt
   ```

2. En ONVO Live, editá el destino firmado que apunta a `https://bzhqprxolseyxuuwodqs.supabase.co/functions/v1/coach-billing-webhook`. Conservá los eventos existentes y agregá `subscription_schedule.activated`. Confirmá que estén `payment_intent.succeeded`, `subscription_renewal.succeeded` y `subscription_renewal.failed`. Conservá la URL y el secreto. Usá **Probar conexión** y verificá el resultado `2xx` en **Ver entregas**. [Webhooks de ONVO](https://docs.onvopay.com/webhooks)
3. Exportá el catálogo real actualizado, actualizá el contrato de publicación siguiendo la guía general, ejecutá `npm run build:release` desde `smart-coach-v2` y publicá el artefacto en el sitio existente de Netlify. [Catálogo y build](PRODUCTION_DEPLOYMENT.md#catálogo-y-compilación) · [Publicación en Netlify](PRODUCTION_DEPLOYMENT.md#netlify)
4. Con las altas programadas apagadas, comprobá que **Perfil → Facturación** siga disponible, que los clientes suscritos mantengan sus acciones habituales y que una cuenta con Pro manual conserve su fecha y su acceso.

## 4. Habilitar y verificar el piloto

Antes de habilitar las altas, confirmá que ONVO tenga configurado el umbral de USD 20 para 3DS en la cuenta Live de Zummith y que aplique al primer cobro programado de USD 18.15. Verificá ese mismo importe y moneda en el precio Live de Pro.

Confirmá que la cuenta del piloto esté incluida en `COACH_BILLING_LIVE_COACH_IDS`, que el flag de Live habitual siga activo y que `ONVO_SUBSCRIPTION_WEBHOOK_SIGNING_SECRET` y `ONVO_SUBSCRIPTION_WEBHOOK_ACCOUNT_ID` correspondan al endpoint firmado y a la cuenta Live correctos. La lista se comparte con el piloto de facturación actual. Conservá las invitaciones vigentes al agregar una cuenta autorizada. Cuando pasen estas verificaciones, habilitá las altas programadas.

```sh
supabase secrets set --remote=bzhqprxolseyxuuwodqs COACH_BILLING_LIVE_SCHEDULES_ENABLED=true
```

En la sesión de la cuenta piloto, comprobá el monto, la frecuencia y la fecha de inicio antes de autorizar. La titular registra su tarjeta y confirma la programación desde su propia sesión. Verificá que ONVO muestre una programación `not_started`, que el primer cobro quede pendiente de su fecha y que Zummith conserve el Pro manual. Tras el primer cobro, cotejá la factura pagada, las entregas firmadas y la nueva fecha de acceso. Registrá la versión de las funciones, los IDs de las entregas y el resultado sin incluir claves ni datos de tarjeta. [Cargos recurrentes de ONVO](https://docs.onvopay.com/payments/subscriptions)

Los avisos de renovación al cliente se gestionan en ONVO Live con el correo asociado al cliente. El ajuste de renovación cubre resultados aprobados y fallidos. La entrega de un comprobante por el primer cobro se verifica por separado. [Notificaciones de ONVO](https://onvopay.com/account?section=notifications)

## Pausar altas y recuperar el servicio

Poné `COACH_BILLING_LIVE_SCHEDULES_ENABLED=false` para pausar altas nuevas. Conservá las dos funciones actualizadas, el modo Live y el webhook firmado mientras existan programaciones pendientes. Las programaciones ya autorizadas siguen vigentes y ONVO puede intentar cobrarlas. Si la respuesta al alta quedó pendiente, Zummith sigue buscando la programación en ONVO y suspende los reintentos de creación. La cancelación de una programación concreta se confirma desde Facturación u ONVO según su estado. Conservá la migración y el historial. Si hace falta recuperar un despliegue previo de Netlify, evaluá si esa interfaz permite administrar las programaciones ya autorizadas y mantené activa la conciliación del backend. [Cancelación en ONVO](https://docs.onvopay.com/payments/subscription-schedules#liberar-o-cancelar)

```sh
supabase secrets set --remote=bzhqprxolseyxuuwodqs COACH_BILLING_LIVE_SCHEDULES_ENABLED=false
```
