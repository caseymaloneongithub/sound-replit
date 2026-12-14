import { Link, useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  ShoppingCart,
  Users,
  FileText,
  TruckIcon,
  DollarSign,
  UserCog,
  Building2,
  Palette,
  ShoppingBag,
  Box,
  Repeat,
  Receipt,
  Tags,
  Landmark,
  Calculator,
  FileCheck,
  ClipboardCheck,
  Boxes,
  Building,
  FlaskConical,
  Factory,
  PackageCheck,
  LayoutDashboard,
  CalendarDays,
  FileSpreadsheet,
  Send,
  Activity,
  Cylinder,
  Navigation, Truck, TrendingUp, TicketPercent, ClipboardList } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { useNewContactCount } from "@/components/staff/contact-requests-panel";
import { useOverdueChecklist } from "@/hooks/use-overdue-checklist";

interface NavItem {
  title: string;
  href: string;
  icon: React.ComponentType<{ className?: string }>;
  adminOnly?: boolean;
  /** A staff login's shortcut to a page admins reach from elsewhere in the menu. */
  staffOnly?: boolean;
  /** Narrower still: super admins only (operational pages). */
  superAdminOnly?: boolean;
  /** Show the "Admin" pill — only for admin items inside sections staff can also see. */
  adminBadge?: boolean;
  /** Extra paths that keep this item highlighted (e.g. the second tab of a merged page). */
  alsoMatch?: string[];
  /** Live to-do count; rendered only when > 0. */
  count?: number;
}

interface NavSection {
  title: string;
  adminOnly?: boolean;
  /** Narrower still: super admins only (operational pages). */
  superAdminOnly?: boolean;
  items: NavItem[];
}

/**
 * Checklist tasks that came due before this week and were never checked off: the very
 * list the Weekly Checklist page shows (hooks/use-overdue-checklist), so the badge and
 * the page always agree. Always zero for a staff login, which has no checklist.
 */
function useOverdueChecklistCount(): number {
  return useOverdueChecklist().length;
}

interface StaffSidebarProps {
  onLinkClick?: () => void;
  // Rendered beside the heading — the layout's collapse button lives here, IN the
  // flow, because the sticky site header covers anything pinned to the top edge.
  headerAction?: React.ReactNode;
}

export function StaffSidebar({ onLinkClick, headerAction }: StaffSidebarProps) {
  const [location] = useLocation();
  const { user } = useAuth();
  const overdueCount = useOverdueChecklistCount();
  const newContactCount = useNewContactCount();

  // Check if user has elevated privileges (admin or super_admin)
  const isElevated = user?.role === "admin" || user?.role === "super_admin";

  // Ordered by how often each page is touched: daily work first, setup and money last.
  // A staff login sees the Orders Board, the Tank Map, Deliveries & Routes, Driver Mode,
  // the materials count and Wholesale Orders (owner, 2026-12-10: "Staff should really only
  // be able to check off tasks on the tank map and mark orders ready and fulfilled", then
  // stock, the count, deliveries, routes and delivery days), and since 2026-12-14 Retail
  // Orders, Productions, Materials and Purchase Orders (owner: "Add the following pages
  // for staff"). Every other page is admins and up: in a section staff can see, each of
  // those items says adminOnly itself.
  const navSections: NavSection[] = [
    {
      // "This Week", with the Tank Map and Deliveries & Routes in it (owner, 2026-12-07: "Let's
      // move the Tank Map up into the TODAY section of the menu. Let's rename TODAY to THIS
      // WEEK"; "Deliveries and Routes should be up there too.").
      title: "This Week",
      items: [
        { title: "Orders Board", href: "/staff-portal/orders-board", icon: CalendarDays },
        { title: "Tank Map", href: "/staff-portal/tanks", icon: Cylinder },
        {
          title: "Deliveries & Routes",
          href: "/staff-portal/wholesale/delivery-report",
          icon: TruckIcon,
          alsoMatch: ["/staff-portal/wholesale/delivery-routes"],
        },
        { title: "Driver Mode", href: "/driver", icon: Navigation },
        { title: "Materials Count", href: "/inventory/materials/count", icon: ClipboardList, staffOnly: true, alsoMatch: ["/inventory/materials/count-sheet"] },
        // The owner's list of filings, payroll and renewals: admins and up (owner, 2026-11-30).
        { title: "Weekly Checklist", href: "/staff-portal/checklist", icon: ClipboardCheck, adminOnly: true, count: overdueCount },
      ],
    },
    {
      title: "Wholesale",
      items: [
        { title: "Orders", href: "/staff-portal/wholesale/orders", icon: FileText },
        { title: "Place Order", href: "/staff-portal/wholesale/place-order", icon: ShoppingCart, adminOnly: true },
        { title: "Customers", href: "/staff-portal/wholesale/customers", icon: Users, count: newContactCount, adminOnly: true },
        { title: "Leads", href: "/staff-portal/wholesale/leads", icon: Building2, adminOnly: true },
        { title: "Invoices", href: "/staff-portal/wholesale/invoices", icon: FileCheck, adminOnly: true, adminBadge: true },
      ],
    },
    {
      title: "Retail",
      items: [
        { title: "Orders", href: "/retail/orders", icon: ShoppingCart },
        { title: "Customers", href: "/retail/customers", icon: Users, adminOnly: true },
        { title: "Subscriptions", href: "/retail/subscriptions", icon: Repeat, adminOnly: true },
        // Codes for money off one-time web orders (owner, 2026-12-07): admins and up.
        { title: "Coupon Codes", href: "/admin/coupons", icon: TicketPercent, adminOnly: true },
      ],
    },
    {
      title: "Brewing & Inventory",
      items: [
        { title: "Production Plan", href: "/admin/production-plan", icon: CalendarDays, adminOnly: true },
        { title: "Dashboard", href: "/inventory/dashboard", icon: LayoutDashboard, adminOnly: true },
        { title: "Productions", href: "/inventory/productions", icon: Factory },
        { title: "Recipes", href: "/inventory/recipes", icon: FlaskConical, adminOnly: true },
        { title: "Materials", href: "/inventory/materials", icon: Boxes },
        { title: "Purchase Orders", href: "/inventory/purchase-orders", icon: PackageCheck },
        { title: "Suppliers", href: "/inventory/suppliers", icon: Building, adminOnly: true },
      ],
    },
    {
      title: "Catalog",
      adminOnly: true,
      items: [
        { title: "Flavors", href: "/admin/flavors", icon: Palette, adminOnly: true },
        { title: "Retail Products", href: "/admin/retail-products", icon: ShoppingBag, adminOnly: true },
        { title: "Wholesale Units", href: "/admin/wholesale-units", icon: Box, adminOnly: true },
        { title: "Shipping", href: "/admin/shipping", icon: Truck, adminOnly: true },
      ],
    },
    {
      title: "Money",
      // Money is admin-and-up territory (owner, 2026-08-31) — staff see operations,
      // not revenue.
      adminOnly: true,
      items: [
        { title: "Revenue", href: "/reports", icon: DollarSign },
        { title: "Profitability", href: "/admin/profitability", icon: TrendingUp, adminOnly: true },
        { title: "Accounting", href: "/admin/accounting", icon: Calculator, adminOnly: true },
        { title: "Filing Numbers", href: "/admin/filing-numbers", icon: FileSpreadsheet, adminOnly: true },
        { title: "Transactions", href: "/admin/accounting/transactions", icon: Receipt, adminOnly: true },
        { title: "Categories", href: "/admin/accounting/categories", icon: Tags, adminOnly: true },
        { title: "Bank Connections", href: "/admin/accounting/banks", icon: Landmark, adminOnly: true },
      ],
    },
    {
      title: "Admin",
      adminOnly: true,
      items: [
        // The page and every endpoint behind it are super-admin only; admins used to
        // land on an empty tab.
        { title: "User Management", href: "/admin/users", icon: UserCog, adminOnly: true, superAdminOnly: true },
        { title: "Email Campaign", href: "/admin/email-campaign", icon: Send, adminOnly: true },
        { title: "Site Events", href: "/admin/ops-events", icon: Activity, adminOnly: true, superAdminOnly: true },
      ],
    },
  ];

  const isShown = (item: NavItem) =>
    (!item.adminOnly || isElevated) && (!item.staffOnly || !isElevated) && (!item.superAdminOnly || user?.role === "super_admin");
  const matches = (href: string) => location === href || location.startsWith(href + "/");
  /** How closely an item fits the page: the length of its longest path the page is under, or 0. */
  const reach = (item: NavItem) =>
    Math.max(0, ...[item.href, ...(item.alsoMatch ?? [])].filter(matches).map((href) => href.length));
  // One item lights up per page. Where two fit, the closer one does: a staff login on the
  // materials count has both Materials Count and Materials, and the count is under Materials.
  const closest = Math.max(
    0,
    ...navSections.filter((section) => !section.adminOnly || isElevated).flatMap((section) => section.items.filter(isShown)).map(reach),
  );

  return (
    <aside className="w-64 border-r bg-card/50 min-h-screen">
      <div className="p-6 flex items-start justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold mb-1">Staff & Admin</h2>
          <p className="text-sm text-muted-foreground">Management Portal</p>
        </div>
        {headerAction}
      </div>

      <nav className="px-3 space-y-6 pb-8">
        {navSections.map((section) => {
          if (section.adminOnly && !isElevated) return null;
          const visibleItems = section.items.filter(isShown);
          if (visibleItems.length === 0) return null;

          return (
            <div key={section.title}>
              <h3 className="px-3 mb-2 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                {section.title}
              </h3>
              <div className="space-y-1">
                {visibleItems.map((item) => {
                  const Icon = item.icon;
                  // /admin/accounting has child routes that are their own nav items, so it
                  // only highlights on exact match.
                  const isExactMatchRoute = item.href === "/admin/accounting";
                  const isActive = isExactMatchRoute
                    ? location === item.href
                    : reach(item) > 0 && reach(item) === closest;

                  return (
                    <Button
                      key={item.href}
                      variant={isActive ? "default" : "ghost"}
                      className="w-full justify-start gap-3"
                      data-testid={`staff-nav-${item.href.replace(/\//g, "-")}`}
                      asChild
                      onClick={onLinkClick}
                    >
                      <Link href={item.href}>
                        <Icon className="w-4 h-4" />
                        <span>{item.title}</span>
                        {item.count ? (
                          <span className="ml-auto rounded-full bg-cedar px-2 py-0.5 text-xs font-semibold text-white" data-testid={`nav-count-${item.href.replace(/\//g, "-")}`}>
                            {item.count}
                          </span>
                        ) : item.adminBadge ? (
                          <Badge variant="secondary" className="ml-auto text-xs">
                            Admin
                          </Badge>
                        ) : null}
                      </Link>
                    </Button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </nav>
    </aside>
  );
}
