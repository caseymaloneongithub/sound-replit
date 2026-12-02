import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { apiRequest, apiErrorMessage } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

/**
 * Sends the customer to Stripe's page for their cards, in this tab (owner,
 * 2026-12-01). It used to open a new tab, but only once the server had replied
 * with the link, and by then the tap is over: a phone's pop-up blocker can
 * refuse a tab opened that late, and the button then looked like it did nothing.
 * Going there in the same tab always works, and Stripe's own Return link comes
 * back to My Account.
 */
export function useBillingPortal() {
  const { toast } = useToast();
  // True from the moment the link arrives until this page is gone. The request
  // is finished by then, but the browser is still on its way to Stripe, and the
  // button should not look ready for another tap.
  const [leaving, setLeaving] = useState(false);

  // Back from Stripe can bring this page back exactly as it was left.
  useEffect(() => {
    const restored = (e: PageTransitionEvent) => {
      if (e.persisted) setLeaving(false);
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);

  // And if the browser never left (no connection, or stopped), the button comes back.
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => setLeaving(false), 10_000);
    return () => window.clearTimeout(timer);
  }, [leaving]);

  const mutation = useMutation({
    mutationFn: async (): Promise<{ url?: string }> => apiRequest("POST", "/api/create-billing-portal", {}),
    onSuccess: (data) => {
      if (!data?.url) {
        toast({ title: "Couldn't open your payment methods", description: "Please try again.", variant: "destructive" });
        return;
      }
      setLeaving(true);
      window.location.assign(data.url);
    },
    onError: (error: unknown) => {
      toast({
        title: "Couldn't open your payment methods",
        description: apiErrorMessage(error, "Please try again."),
        variant: "destructive",
      });
    },
  });

  return {
    open: () => mutation.mutate(),
    opening: mutation.isPending || leaving,
  };
}
