import { neon } from '@neondatabase/serverless';
import { NextRequest, NextResponse } from 'next/server';
import { getSectorRole, SECTOR_COOKIE } from '../../../../lib/sector-auth';
export const dynamic = 'force-dynamic';

const sectors: Record<string,string[]> = {
  'CORTE LASER':['CORPO','FUNDO','TAMPA'],
  'RADIADOR':['CORTE','DOBRA','ESTAMPAGEM','RADIADOR SOLDADO'],
  'BORDEADEIRA':['BORDA','ESTAMPAGEM','NÚMERO DE SÉRIE'],
  'PRENSA':['PARA RAIO','SUPORTE DE PLACA','SUPORTE DE POSTE','CORPO NÚMERO DE SÉRIE'],
  'PLASMA':['FERRAGEM','FERRAGEM INFERIOR','FERRAGEM SUPERIOR'],
  'DOBRADEIRA':['DOBRA','DOBRA SUPERIOR','DOBRA INFERIOR']
};

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const fileType = String(body.fileType || '');
    const rows = Array.isArray(body.rows) ? body.rows : [];
    const role = getSectorRole(req.cookies.get(SECTOR_COOKIE)?.value);
    if (fileType === 'FERRAGEM' && role !== 'ferragem') return NextResponse.json({ error: 'Acesso Ferragem necessário para importar esta planilha.' }, { status: 401 });
    if (fileType === 'DEMAIS' && role !== 'laser') return NextResponse.json({ error: 'Acesso Laser necessário para importar esta planilha.' }, { status: 401 });
    if (!['FERRAGEM','DEMAIS'].includes(fileType) || !rows.length || rows.length > 10000)
      return NextResponse.json({ error: 'Envie uma planilha válida com até 10.000 linhas.' }, { status: 400 });

    for (const row of rows) {
      const process = String(row.process_type || '').toUpperCase();
      const stage = String(row.operation_type || '').toUpperCase();
      const ferragem = (process === 'PLASMA' && ['FERRAGEM','FERRAGEM INFERIOR','FERRAGEM SUPERIOR'].includes(stage)) || (process === 'DOBRADEIRA' && ['DOBRA','DOBRA SUPERIOR','DOBRA INFERIOR'].includes(stage));
      if (!(sectors[process] || []).includes(stage) ||
          !String(row.op_number || '').trim() ||
          !/^\d{4}-\d{2}-\d{2}$/.test(String(row.scheduled_date || '')) ||
          (fileType === 'FERRAGEM' && !ferragem) ||
          (fileType === 'DEMAIS' && ferragem)) {
        return NextResponse.json({ error: 'A planilha contém linhas incompatíveis com a opção escolhida, ou dados inválidos.' }, { status: 400 });
      }
    }
    // Evita que duas linhas da mesma importação disputem a mesma chave única no UPSERT.
    // Duplicatas idênticas são ignoradas; linhas com a mesma chave e dados diferentes
    // são recusadas com mensagem clara para não perder quantidades silenciosamente.
    const uniqueRows = new Map<string, string>();
    const filteredRows: typeof rows = [];
    for (const row of rows) {
      const key = [
        String(row.process_type || '').trim().toUpperCase(),
        String(row.operation_type || '').trim().toUpperCase(),
        String(row.op_number || '').trim(),
        String(row.scheduled_date || '').trim(),
        String(row.series_start || '').trim(),
        String(row.series_end || '').trim()
      ].join('|');
      const signature = JSON.stringify(row);
      const previous = uniqueRows.get(key);
      if (previous !== undefined) {
        if (previous !== signature) {
          return NextResponse.json({
            error: 'A planilha contém a mesma OP, atividade, data e série mais de uma vez com dados diferentes. Revise essas linhas antes de importar.'
          }, { status: 400 });
        }
        continue;
      }
      uniqueRows.set(key, signature);
      filteredRows.push(row);
    }

    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL ausente');
    const sql = neon(process.env.DATABASE_URL);
    const result = await sql.query(`
      WITH incoming_raw AS MATERIALIZED (
        SELECT x.*, e.ord
        FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS e(value, ord)
        CROSS JOIN LATERAL jsonb_to_record(e.value) AS x(
          process_type text, operation_type text, op_number text, parent_op text,
          scheduled_date date, series_start text, series_end text, client_name text,
          client_code text, product_reference text, product_description text,
          production_line text, power_pa text, order_quantity integer,
          planned_quantity integer, source_status text
        )
      ),
      incoming AS MATERIALIZED (
        SELECT DISTINCT ON (
          process_type, operation_type, op_number, scheduled_date,
          COALESCE(series_start,''), COALESCE(series_end,'')
        )
          process_type, operation_type, op_number, parent_op, scheduled_date,
          series_start, series_end, client_name, client_code, product_reference,
          product_description, production_line, power_pa, order_quantity,
          planned_quantity, source_status
        FROM incoming_raw
        ORDER BY
          process_type, operation_type, op_number, scheduled_date,
          COALESCE(series_start,''), COALESCE(series_end,''), ord DESC
      ),
      upserted AS (
        INSERT INTO process_schedule (
          process_type, operation_type, op_number, parent_op, scheduled_date,
          series_start, series_end, client_name, client_code, product_reference,
          product_description, production_line, power_pa, order_quantity,
          planned_quantity, source_status, updated_at
        )
        SELECT
          process_type, operation_type, op_number, parent_op, scheduled_date,
          series_start, series_end, client_name, client_code, product_reference,
          product_description, production_line, power_pa, order_quantity,
          planned_quantity, '__ACTIVE__', NOW()
        FROM incoming
        ON CONFLICT (process_type, operation_type, op_number, scheduled_date, series_start, series_end)
        DO UPDATE SET
          parent_op = EXCLUDED.parent_op, client_name = EXCLUDED.client_name,
          client_code = EXCLUDED.client_code, product_reference = EXCLUDED.product_reference,
          product_description = EXCLUDED.product_description, production_line = EXCLUDED.production_line,
          power_pa = EXCLUDED.power_pa, order_quantity = EXCLUDED.order_quantity,
          planned_quantity = EXCLUDED.planned_quantity, source_status = '__ACTIVE__',
          updated_at = NOW()
        RETURNING id, process_type, operation_type, op_number, scheduled_date, series_start, series_end
      ),
      SELECT
        (SELECT COUNT(*)::int FROM upserted) AS imported,
        ((SELECT COUNT(*) FROM incoming_raw) - (SELECT COUNT(*) FROM incoming))::int AS ignored_duplicates
    `, [JSON.stringify(filteredRows)]);
    return NextResponse.json({ success: true, imported: Number(result[0]?.imported || 0), movedEntries: 0, archived: 0, ignored: Number(result[0]?.ignored_duplicates || 0) });
  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: 'Não foi possível adicionar a planilha ao banco de produção.' }, { status: 500 });
  }
}
