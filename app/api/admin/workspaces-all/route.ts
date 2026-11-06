import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { getSupabaseAdmin } from '@/lib/supabase';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const auth = await requireAdmin();
    if (!auth.ok) return auth.response;

    const supabase = getSupabaseAdmin();
    const { searchParams } = new URL(req.url);
    const search = searchParams.get('search') ?? '';
    const tier = searchParams.get('tier') ?? '';

    let query = supabase
      .from('workspaces')
      .select('*, workspace_members!inner(count), workspace_subscriptions!left(plan_id, status)')
      .order('created_at', { ascending: false });

    if (search) {
      query = query.ilike('name', `%${search}%`);
    }

    const { data: workspaces, error } = await query;

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const mapped = (workspaces ?? []).map((ws) => {
      const w = ws as Record<string, unknown>;
      const members = w['workspace_members'] as { count?: number }[];
      const subscriptions = w['workspace_subscriptions'] as { plan_id?: string; status?: string }[] | null;
      const sub = Array.isArray(subscriptions) ? subscriptions[0] : null;
      return {
        id: w.id as string,
        name: w.name as string,
        description: (w.description as string) ?? '',
        ownerId: w.owner_id as string,
        memberCount: members?.[0]?.count ?? 0,
        logoUrl: (w.logo_url as string) ?? null,
        subscriptionTier: sub?.plan_id ?? 'free',
        subscriptionStatus: sub?.status ?? 'inactive',
        subscriptionAmount: 0,
        createdAt: w.created_at as string,
        updatedAt: w.updated_at as string,
      };
    });

    const filtered = tier ? mapped.filter((w) => w.subscriptionTier === tier) : mapped;

    return NextResponse.json({ workspaces: filtered });
  } catch (err) {
    const message = err instanceof Error ? err.message : '获取工作区列表失败';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const auth = await requireAdmin();
    if (!auth.ok) return auth.response;

    const supabase = getSupabaseAdmin();
    const body = await req.json();
    const { workspaceId, action, tier } = body as Record<string, unknown>;

    if (!workspaceId) {
      return NextResponse.json({ error: '缺少 workspaceId' }, { status: 400 });
    }

    if (action === 'suspend') {
      await supabase
        .from('workspaces')
        .update({ status: 'suspended' })
        .eq('id', workspaceId);
      return NextResponse.json({ ok: true, action: 'suspended' });
    }

    if (action === 'activate') {
      await supabase
        .from('workspaces')
        .update({ status: 'active' })
        .eq('id', workspaceId);
      return NextResponse.json({ ok: true, action: 'activated' });
    }

    if (action === 'delete') {
      await supabase.from('workspace_members').delete().eq('workspace_id', workspaceId);
      await supabase.from('workspaces').delete().eq('id', workspaceId);
      return NextResponse.json({ ok: true, action: 'deleted' });
    }

    if (action === 'change-plan' && typeof tier === 'string') {
      if (!['free', 'pro', 'enterprise'].includes(tier)) {
        return NextResponse.json({ error: '无效套餐' }, { status: 400 });
      }
      const { data: existing } = await supabase
        .from('workspace_subscriptions')
        .select('id, stripe_subscription_id, plan_id')
        .eq('workspace_id', workspaceId)
        .maybeSingle();
      if (tier !== 'free' || existing?.stripe_subscription_id) {
        return NextResponse.json(
          { error: '付费套餐必须通过 Stripe Checkout/Portal 变更，管理员不能绕过账单系统' },
          { status: 409 },
        );
      }
      const { error } = await supabase
        .from('workspace_subscriptions')
        .upsert(
          { workspace_id: workspaceId, plan_id: 'free', status: 'active' },
          { onConflict: 'workspace_id' },
        );
      if (error) throw error;
      return NextResponse.json({ ok: true, action: 'plan_changed', tier });
    }

    return NextResponse.json({ error: '无效 action' }, { status: 400 });
  } catch (err) {
    const message = err instanceof Error ? err.message : '操作失败';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
