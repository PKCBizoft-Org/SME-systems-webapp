import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getCaller, emailVerifiedRecently } from "@/lib/serverSecurity";

export async function GET(request: NextRequest) {
  try {
    const authorization = request.headers.get("authorization");

    if (!authorization?.startsWith("Bearer ")) {
      return NextResponse.json(
        { error: "Authentication is required." },
        { status: 401 },
      );
    }

    const accessToken = authorization.slice(7).trim();
    const tenantId = request.nextUrl.searchParams.get("tenantId")?.trim();

    if (!tenantId) {
      return NextResponse.json(
        { error: "A tenant is required." },
        { status: 400 },
      );
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !supabaseAnonKey) {
      return NextResponse.json(
        { error: "Supabase server configuration is missing." },
        { status: 500 },
      );
    }

    if (!serviceRoleKey) {
      return NextResponse.json(
        {
          error:
            "SUPABASE_SERVICE_ROLE_KEY is not set on the server.",
        },
        { status: 500 },
      );
    }

    const callerClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
    });

    const { data: userData, error: userError } =
      await callerClient.auth.getUser(accessToken);

    if (userError || !userData.user) {
      return NextResponse.json(
        { error: "Your session is invalid or expired." },
        { status: 401 },
      );
    }

    const verifiedCaller = await getCaller(request);
    if (!verifiedCaller || !(await emailVerifiedRecently(verifiedCaller, "users", 10 * 60))) {
      return NextResponse.json(
        {
          error: "Verification is required. Enter your secondary password.",
          code: "otp_required",
        },
        { status: 403 },
      );
    }

    const { data: callerMembership, error: callerMembershipError } =
      await callerClient
        .from("tenant_users")
        .select("role")
        .eq("user_id", userData.user.id)
        .eq("tenant_id", tenantId)
        .maybeSingle();

    if (callerMembershipError) {
      return NextResponse.json(
        { error: "Unable to verify your admin access." },
        { status: 500 },
      );
    }

    if (!callerMembership || callerMembership.role !== "admin") {
      return NextResponse.json(
        { error: "Only tenant admins can view this list." },
        { status: 403 },
      );
    }

    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: memberships, error: membershipError } = await adminClient
      .from("tenant_users")
      .select("user_id, role, can_collect")
      .eq("tenant_id", tenantId);

    if (membershipError) {
      return NextResponse.json(
        { error: `Unable to load tenant users: ${membershipError.message}` },
        { status: 500 },
      );
    }

    const userIds = (memberships || []).map((m) => m.user_id);

    if (userIds.length === 0) {
      return NextResponse.json({ users: [] });
    }

    const { data: profiles, error: profilesError } = await adminClient
      .from("profiles")
      .select("id, email, role")
      .in("id", userIds);

    if (profilesError) {
      return NextResponse.json(
        { error: `Unable to load profiles: ${profilesError.message}` },
        { status: 500 },
      );
    }

    /*
      auth.admin.listUsers() is paginated. 200 per page comfortably
      covers a small-to-mid tenant; if this ever needs to scale much
      further, this would need to loop through pages instead.
    */
    const { data: authUsersPage, error: authUsersError } =
      await adminClient.auth.admin.listUsers({ perPage: 200 });

    if (authUsersError) {
      return NextResponse.json(
        { error: `Unable to load account status: ${authUsersError.message}` },
        { status: 500 },
      );
    }

    const authUserMap = new Map(
      authUsersPage.users.map((u) => [u.id, u]),
    );
    const profileMap = new Map((profiles || []).map((p) => [p.id, p]));

    const { data: staffDetails } = await adminClient
      .from("user_profiles")
      .select("user_id, full_name, employee_number, mobile_number, purok, region_code, province_code, city_municipality_code, barangay_code")
      .in("user_id", userIds);
    const detailsMap = new Map((staffDetails || []).map((d) => [d.user_id, d]));

    // Readable addresses: look up the names for the saved location codes.
    const codes = new Set<string>();
    (staffDetails || []).forEach((d) => {
      [d.region_code, d.province_code, d.city_municipality_code, d.barangay_code].forEach((c) => {
        if (c) codes.add(c as string);
      });
    });
    const nameByCode = new Map<string, string>();
    if (codes.size > 0) {
      const { data: places } = await adminClient
        .from("ph_locations")
        .select("code, name")
        .in("code", [...codes]);
      (places || []).forEach((pl) => nameByCode.set(pl.code as string, pl.name as string));
    }
    const addressOf = (d: Record<string, unknown> | undefined) => {
      if (!d) return null;
      const purok = String(d.purok || "").trim().replace(/^purok\s*/i, "");
      const parts = [
        nameByCode.get(d.barangay_code as string),
        nameByCode.get(d.city_municipality_code as string),
        nameByCode.get(d.province_code as string),
        nameByCode.get(d.region_code as string),
        purok ? `Purok ${purok}` : null,
      ].filter(Boolean);
      return parts.length ? parts.join(", ") : null;
    };

    const invitedByIds = Array.from(
      new Set(
        (memberships || [])
          .map((m) => authUserMap.get(m.user_id)?.user_metadata?.invited_by_id)
          .filter((id): id is string => Boolean(id)),
      ),
    );

    const invitedByEmailMap = new Map<string, string>();
    invitedByIds.forEach((id) => {
      const authUser = authUserMap.get(id);
      if (authUser?.email) {
        invitedByEmailMap.set(id, authUser.email);
      }
    });

    // A membership whose login account was deleted (for example in the
    // Supabase dashboard) is a leftover: don't list it, it can't be managed.
    const users = (memberships || []).filter((m) => authUserMap.has(m.user_id)).map((m) => {
      const profile = profileMap.get(m.user_id);
      const authUser = authUserMap.get(m.user_id);

      const invitedById = authUser?.user_metadata?.invited_by_id as
        | string
        | undefined;
      const invitedByEmailFromMetadata = authUser?.user_metadata
        ?.invited_by_email as string | undefined;

      return {
        id: m.user_id,
        email: authUser?.email || profile?.email || "(no email on file)",
        profileRole: profile?.role || null,
        tenantRole: m.role,
        canCollect: Boolean(m.can_collect),
        status: authUser?.last_sign_in_at ? "active" : "pending",
        fullName: detailsMap.get(m.user_id)?.full_name || null,
        employeeNumber: detailsMap.get(m.user_id)?.employee_number || null,
        mobileNumber: detailsMap.get(m.user_id)?.mobile_number || null,
        addressText: addressOf(detailsMap.get(m.user_id)),
        deactivated: Boolean(
          (authUser as { banned_until?: string | null } | undefined)?.banned_until &&
            new Date((authUser as { banned_until?: string }).banned_until as string) > new Date(),
        ),
        mustChangePassword: Boolean(authUser?.app_metadata?.must_change_password),
        tempExpiresAt: (authUser?.app_metadata?.temp_expires_at as string | undefined) || null,
        invitedByEmail:
          invitedByEmailFromMetadata ||
          (invitedById ? invitedByEmailMap.get(invitedById) : null) ||
          null,
      };
    });

    users.sort((a, b) => a.email.localeCompare(b.email));

    return NextResponse.json({ users });
  } catch (error) {
    console.error("List users route error:", error);
    return NextResponse.json(
      { error: "An unexpected error occurred while loading users." },
      { status: 500 },
    );
  }
}