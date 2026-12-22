import { Switch, Route, Redirect, useLocation } from "wouter";
import { useEffect, useRef } from "react";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider } from "@/hooks/use-auth";
import { Navbar } from "@/components/layout/navbar";
import { ImpersonationBanner } from "@/components/layout/impersonation-banner";
import { ProtectedRoute, StaffProtectedRoute, AdminProtectedRoute, SuperAdminProtectedRoute, WholesaleCustomerProtectedRoute } from "@/lib/protected-route";
import { ErrorBoundary } from "@/components/error-boundary";
import AuthPage from "@/pages/auth-page";
import StaffLogin from "@/pages/staff-login";
import WholesaleLogin from "@/pages/wholesale-login";
import WholesaleApply from "@/pages/wholesale-apply";
import WholesaleClaim from "@/pages/wholesale-claim";
import WholesaleGuestOrder from "@/pages/wholesale-guest-order";
import ForgotPassword from "@/pages/forgot-password";
import ResetPassword from "@/pages/reset-password";
import WholesaleCustomerPlaceOrder from "@/pages/wholesale-customer-place-order";
import WholesaleCustomerOrders from "@/pages/wholesale-customer-orders";
import WholesaleCustomerLocations from "@/pages/wholesale-customer-locations";
import ShopFlavors from "@/pages/shop-flavors";
import ShopFlavor from "@/pages/shop-flavor";
import Home from "@/pages/home";
import OurKombucha from "@/pages/our-kombucha";
import MyAccount from "@/pages/my-account";
import Subscribe from "@/pages/subscribe";
import ProductSubscribe from "@/pages/product-subscribe";
import Checkout from "@/pages/checkout";
import CartCheckout from "@/pages/cart-checkout";
import CheckoutSuccess from "@/pages/checkout-success";
import SubscriptionSuccess from "@/pages/subscription-success";
import WholesalePlaceOrder from "@/pages/wholesale-place-order";
import WholesaleOrders from "@/pages/wholesale-orders";
import WholesaleDeliveryReport from "@/pages/wholesale-delivery-report";
import WholesaleCustomers from "@/pages/wholesale-customers";
import WholesaleCustomerHistory from "@/pages/wholesale-customer-history";
import WholesaleInvoice from "@/pages/wholesale-invoice";
import WholesaleInvoices from "@/pages/wholesale-invoices";
import WholesalePaymentSuccess from "@/pages/wholesale-payment-success";
import RetailOrders from "@/pages/retail-orders";
import RetailSubscriptions from "@/pages/retail-subscriptions";
import RetailCustomers from "@/pages/retail-customers";
import RetailCustomerHistory from "@/pages/retail-customer-history";
import Materials from "@/pages/materials";
import MaterialCountSheet from "@/pages/material-count-sheet";
import MaterialCountEntry from "@/pages/material-count-entry";
import Suppliers from "@/pages/suppliers";
import Recipes from "@/pages/recipes";
import Productions from "@/pages/productions";
import PurchaseOrders from "@/pages/purchase-orders";
import InventoryDashboard from "@/pages/inventory-dashboard";
import Reports from "@/pages/reports";
import Account from "@/pages/account";
import LeadsPage from "@/pages/leads";
import UserManagement from "@/pages/user-management";
import AdminFlavors from "@/pages/admin-flavors";
import AdminProfitability from "@/pages/admin-profitability";
import AdminProductionPlan from "@/pages/admin-production-plan";
import AdminCoupons from "@/pages/admin-coupons";
import AdminRetailProducts from "@/pages/admin-retail-products";
import AdminShipping from "@/pages/admin-shipping";
import AdminWholesaleUnits from "@/pages/admin-wholesale-units";
import AccountingDashboard from "@/pages/accounting-dashboard";
import FilingNumbers from "@/pages/admin-filing-numbers";
import AccountingTransactions from "@/pages/accounting-transactions";
import AccountingCategories from "@/pages/accounting-categories";
import AccountingBanks from "@/pages/accounting-banks";
import AccountingIncomeStatement from "@/pages/accounting-income-statement";
import AdminEmailCampaign from "@/pages/admin-email-campaign";
import AdminOpsEvents from "@/pages/admin-ops-events";
import DeliveryRoutes from "@/pages/delivery-routes";
import DriverMode from "@/pages/driver-mode";
import AdminChecklist from "@/pages/admin-checklist";
import OrdersBoard from "@/pages/orders-board";
import TankMap from "@/pages/tank-map";
import Contact from "@/pages/contact";
import Cart from "@/pages/cart";
import SecurityPolicy from "@/pages/security-policy";
import PrivacyPolicy from "@/pages/privacy-policy";
import DataRetentionPolicy from "@/pages/data-retention-policy";
import NotFound from "@/pages/not-found";

function Router() {
  return (
    <Switch>
      <Route path="/auth" component={AuthPage} />
      <Route path="/staff/login" component={StaffLogin} />
      <Route path="/wholesale/login" component={WholesaleLogin} />
      <Route path="/wholesale/apply" component={WholesaleApply} />
      <Route path="/wholesale/claim" component={WholesaleClaim} />
      <Route path="/wholesale/order" component={WholesaleGuestOrder} />
      <Route path="/forgot-password" component={ForgotPassword} />
      <Route path="/reset-password" component={ResetPassword} />
      <WholesaleCustomerProtectedRoute path="/wholesale-customer" component={() => <Redirect to="/wholesale-customer/place-order" />} />
      <WholesaleCustomerProtectedRoute path="/wholesale-customer/place-order" component={WholesaleCustomerPlaceOrder} />
      <WholesaleCustomerProtectedRoute path="/wholesale-customer/orders" component={WholesaleCustomerOrders} />
      <WholesaleCustomerProtectedRoute path="/wholesale-customer/locations" component={WholesaleCustomerLocations} />
      <WholesaleCustomerProtectedRoute path="/wholesale-customer/invoice/:id" component={WholesaleInvoice} />
      <WholesaleCustomerProtectedRoute path="/wholesale-customer/invoice/:id/payment-success" component={WholesalePaymentSuccess} />
      <Route path="/" component={Home} />
      <Route path="/our-kombucha" component={OurKombucha} />
      {/* Flavor-first shop (owner, 2026-09-12): grid of flavors, then a flavor
          page picking package + one-time/subscribe. The package-first pages are
          retired (owner, 2026-09-11) — old links land on the flavor grid. */}
      <Route path="/shop" component={ShopFlavors} />
      <Route path="/shop/:flavorId" component={ShopFlavor} />
      <Route path="/shop-classic" component={() => <Redirect to="/shop" />} />
      <Route path="/products/:id" component={() => <Redirect to="/shop" />} />
      <Route path="/shop-legacy" component={() => <Redirect to="/shop" />} />
      <Route path="/shop-v2" component={() => <Redirect to="/shop" />} />
      <Route path="/contact" component={Contact} />
      <Route path="/security" component={SecurityPolicy} />
      <Route path="/privacy" component={PrivacyPolicy} />
      <Route path="/data-retention" component={DataRetentionPolicy} />
      <ProtectedRoute path="/my-account" component={MyAccount} />
      <Route path="/subscriptions" component={() => <Redirect to="/my-account" />} />
      <Route path="/my-subscriptions" component={() => <Redirect to="/my-account" />} />
      <Route path="/my-orders" component={() => <Redirect to="/my-account" />} />
      <Route path="/subscribe/:id" component={Subscribe} />
      <Route path="/product-subscribe/:id" component={ProductSubscribe} />
      <Route path="/cart" component={Cart} />
      <Route path="/checkout" component={Checkout} />
      <Route path="/cart-checkout" component={CartCheckout} />
      <Route path="/checkout/success" component={CheckoutSuccess} />
      <Route path="/subscription-success" component={SubscriptionSuccess} />
      
      {/* Legacy wholesale redirects */}
      <Route path="/wholesale" component={() => <Redirect to="/staff-portal/wholesale/orders" />} />
      <Route path="/wholesale/place-order" component={() => <Redirect to="/staff-portal/wholesale/place-order" />} />
      <Route path="/wholesale/orders" component={() => <Redirect to="/staff-portal/wholesale/orders" />} />
      <Route path="/wholesale/delivery-report" component={() => <Redirect to="/staff-portal/wholesale/delivery-report" />} />
      <Route path="/wholesale/customers" component={() => <Redirect to="/staff-portal/wholesale/customers" />} />
      
      {/* Consolidated Staff Portal - Wholesale Section */}
      <AdminProtectedRoute path="/staff-portal/wholesale/place-order" component={WholesalePlaceOrder} />
      <StaffProtectedRoute path="/staff-portal/wholesale/orders" component={WholesaleOrders} />
      <StaffProtectedRoute path="/staff-portal/wholesale/delivery-report" component={WholesaleDeliveryReport} />
      <AdminProtectedRoute path="/staff-portal/wholesale/customers" component={WholesaleCustomers} />
      {/* One customer's own page: orders, deliveries, invoices and payments (owner, 2026-12-21).
          Admins only, like the lists they hang from: staff see a customer's name as plain text. */}
      <AdminProtectedRoute path="/staff-portal/wholesale/customers/:id" component={WholesaleCustomerHistory} />
      <AdminProtectedRoute path="/staff-portal/wholesale/leads" component={LeadsPage} />
      <StaffProtectedRoute path="/staff-portal/wholesale/delivery-routes" component={DeliveryRoutes} />
      {/* Driver mode: the delivery day on a phone (owner, 2026-09-22). Short path — it's the installed app's start page. */}
      <StaffProtectedRoute path="/driver" component={DriverMode} />
      <AdminProtectedRoute path="/staff-portal/wholesale/invoices" component={WholesaleInvoices} />
      {/* A staff login reaches these two pages, Wholesale Orders, Deliveries & Routes,
          Driver Mode and the materials count, and nothing else (owner, 2026-12-10). */}
      <StaffProtectedRoute path="/staff-portal/orders-board" component={OrdersBoard} />
      <StaffProtectedRoute path="/staff-portal/tanks" component={TankMap} />
      {/* The Weekly Checklist is the owner's list of filings, payroll and renewals: admins
          and up, like its API (owner, 2026-11-30). The floor's weekly checklists are on the
          Tank Map, which staff keep. */}
      <AdminProtectedRoute path="/staff-portal/checklist" component={AdminChecklist} />
      
      {/* A shared invoice link (owner, 2026-10-29): the signature in the URL is the key, no login. */}
      <Route path="/invoice/:orderId/:signature/payment-success" component={WholesalePaymentSuccess} />
      <Route path="/invoice/:orderId/:signature" component={WholesaleInvoice} />
      {/* Invoice pages remain accessible outside main navigation. A staff login opens an
          invoice to view and print it (owner, 2026-12-14); paying one is not a staff login's. */}
      <AdminProtectedRoute path="/wholesale/invoice/:id/payment-success" component={WholesalePaymentSuccess} />
      <StaffProtectedRoute path="/wholesale/invoice/:id" component={WholesaleInvoice} />
      {/* A staff login has Retail Orders, Materials, Purchase Orders and Productions (owner,
          2026-12-14); what moves money on Retail Orders is an admin's, on the page and the server. */}
      <StaffProtectedRoute path="/retail/orders" component={RetailOrders} />
      <AdminProtectedRoute path="/retail/subscriptions" component={RetailSubscriptions} />
      <AdminProtectedRoute path="/retail/customers" component={RetailCustomers} />
      <AdminProtectedRoute path="/retail/customers/:id" component={RetailCustomerHistory} />
      {/* Catalog admin: every save on these pages is admin-only on the server and the
          sidebar already hides them from staff, so the pages are admin-only too
          (owner, 2026-10-20: no buttons staff can't use). */}
      <AdminProtectedRoute path="/admin/flavors" component={AdminFlavors} />
      <AdminProtectedRoute path="/admin/retail-products" component={AdminRetailProducts} />
      <AdminProtectedRoute path="/admin/wholesale-units" component={AdminWholesaleUnits} />
      <AdminProtectedRoute path="/admin/shipping" component={AdminShipping} />
      {/* Money pages are admin-and-up (like their APIs): a staff deep-link bounces to
          the orders board instead of rendering a shell of 403s. */}
      <AdminProtectedRoute path="/admin/accounting" component={AccountingDashboard} />
      <AdminProtectedRoute path="/admin/filing-numbers" component={FilingNumbers} />
      <AdminProtectedRoute path="/admin/accounting/transactions" component={AccountingTransactions} />
      <AdminProtectedRoute path="/admin/accounting/categories" component={AccountingCategories} />
      <AdminProtectedRoute path="/admin/accounting/banks" component={AccountingBanks} />
      <AdminProtectedRoute path="/admin/accounting/income-statement" component={AccountingIncomeStatement} />
      <AdminProtectedRoute path="/admin/email-campaign" component={AdminEmailCampaign} />
      <AdminProtectedRoute path="/admin/profitability" component={AdminProfitability} />
      <AdminProtectedRoute path="/admin/production-plan" component={AdminProductionPlan} />
      <AdminProtectedRoute path="/admin/coupons" component={AdminCoupons} />
      <SuperAdminProtectedRoute path="/admin/users" component={UserManagement} />
      <SuperAdminProtectedRoute path="/admin/ops-events" component={AdminOpsEvents} />
      {/* The old /inventory hub duplicated the sidebar; the dashboard is the real front door. */}
      <Route path="/inventory" component={() => <Redirect to="/inventory/dashboard" />} />
      <AdminProtectedRoute path="/inventory/dashboard" component={InventoryDashboard} />
      <StaffProtectedRoute path="/inventory/materials" component={Materials} />
      <StaffProtectedRoute path="/inventory/materials/count-sheet" component={MaterialCountSheet} />
      <StaffProtectedRoute path="/inventory/materials/count" component={MaterialCountEntry} />
      <AdminProtectedRoute path="/inventory/suppliers" component={Suppliers} />
      <AdminProtectedRoute path="/inventory/recipes" component={Recipes} />
      <StaffProtectedRoute path="/inventory/productions" component={Productions} />
      <StaffProtectedRoute path="/inventory/purchase-orders" component={PurchaseOrders} />
      <AdminProtectedRoute path="/reports" component={Reports} />
      <Route path="/account" component={Account} />
      
      {/* The legacy tabbed Staff Portal answered at these two paths; its only two
          non-duplicate tabs (Leads, User Management) became pages of their own. */}
      <Route path="/crm" component={() => <Redirect to="/staff-portal/wholesale/leads" />} />
      <Route path="/user-management" component={() => <Redirect to="/admin/users" />} />
      
      {/* Redirect /staff-portal to wholesale orders by default */}
      <Route path="/staff-portal" component={() => <Redirect to="/staff-portal/orders-board" />} />
      <Route component={NotFound} />
    </Switch>
  );
}

/**
 * Route-aware scroll reset: navigating to a NEW page starts at the top (clicking
 * a product used to open its detail page wherever the shop was scrolled), while
 * Back/Forward (popstate) leaves scrolling to the browser so returning to the
 * shop restores your place.
 */
function ScrollToTop() {
  const [location] = useLocation();
  const cameFromHistoryNav = useRef(false);
  useEffect(() => {
    const onPop = () => { cameFromHistoryNav.current = true; };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => {
    if (cameFromHistoryNav.current) {
      cameFromHistoryNav.current = false;
      return;
    }
    window.scrollTo(0, 0);
  }, [location]);
  return null;
}

function AppContent() {
  const [location] = useLocation();

  const isWholesaleCustomerRoute = location.startsWith('/wholesale-customer');

  return (
    <>
      <ScrollToTop />
      <ImpersonationBanner />
      {!isWholesaleCustomerRoute && <Navbar />}
      <Toaster />
      <ErrorBoundary>
        <Router />
      </ErrorBoundary>
    </>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <AuthProvider>
          <AppContent />
        </AuthProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
