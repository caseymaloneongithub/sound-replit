import { useRef, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { ContactRequestsPanel } from "@/components/staff/contact-requests-panel";
import { AuthorizedContactsDialog } from "@/components/staff/authorized-contacts-dialog";
import { CustomerPricingDialog } from "@/components/staff/customer-pricing-dialog";
import { useAuth } from "@/hooks/use-auth";
import { WholesaleCustomer, insertWholesaleCustomerSchema, WholesaleLocation, insertWholesaleLocationSchema } from "@shared/schema";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { Mail, MapPin, Plus, Loader2, Edit, X, FileDown, Upload, MoreHorizontal, Trash2, DollarSign } from "lucide-react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { StaffLayout } from "@/components/staff/staff-layout";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { z } from "zod";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AddressAutofillFields } from "@/components/address-autofill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { WholesaleCustomerLink } from "@/components/customers/customer-link";

export default function WholesaleCustomers() {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<WholesaleCustomer | null>(null);
  const [emailDialogOpen, setEmailDialogOpen] = useState(false);
  const [locationDialogOpen, setLocationDialogOpen] = useState(false);
  const [pricingDialogOpen, setPricingDialogOpen] = useState(false);
  const { user: currentUser } = useAuth();
  // Creating, editing, deleting and importing customers, the email template and
  // pricing changes are all admin-only on the server; staff get the customer list,
  // contacts, locations and a read-only look at pricing, and no buttons that could
  // only fail (owner, 2026-10-20).
  const isAdmin = currentUser?.role === 'admin' || currentUser?.role === 'super_admin';
  const canEditPricing = isAdmin;
  const [editingLocation, setEditingLocation] = useState<WholesaleLocation | null>(null);
  const [selectedCustomer, setSelectedCustomer] = useState<WholesaleCustomer | null>(null);
  const [newEmail, setNewEmail] = useState("");
  const [templateDialogOpen, setTemplateDialogOpen] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [csvFile, setCsvFile] = useState<File | null>(null);
  const [importErrors, setImportErrors] = useState<string[]>([]);
  const [importResult, setImportResult] = useState<{ imported: number; failed: number; locationsAdded: number; usersCreated: number } | null>(null);
  const [templateEmail, setTemplateEmail] = useState("casey@soundkombucha.com");
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [customerToDelete, setCustomerToDelete] = useState<WholesaleCustomer | null>(null);
  const { toast } = useToast();

  const { data: customers, isLoading } = useQuery<WholesaleCustomer[]>({
    queryKey: ["/api/wholesale/customers"],
  });

  const form = useForm<z.infer<typeof insertWholesaleCustomerSchema>>({
    resolver: zodResolver(insertWholesaleCustomerSchema),
    defaultValues: {
      businessName: "",
      contactName: "",
      email: "",
      phone: "",
      allowOnlinePayment: true,
      allowCardPayment: false,
      paymentReminders: true,
    },
  });

  const createCustomerMutation = useMutation({
    mutationFn: async (data: z.infer<typeof insertWholesaleCustomerSchema>) => {
      return await apiRequest("POST", "/api/wholesale/customers", data);
    },
    onSuccess: () => {
      toast({
        title: "Customer Created",
        description: "Wholesale customer has been created successfully",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/customers"] });
      setDialogOpen(false);
      setEditingCustomer(null);
      form.reset();
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to create customer",
        variant: "destructive",
      });
    },
  });

  const updateCustomerMutation = useMutation({
    mutationFn: async ({ id, data }: { id: string; data: Partial<z.infer<typeof insertWholesaleCustomerSchema>> }) => {
      return await apiRequest("PATCH", `/api/wholesale/customers/${id}`, data);
    },
    onSuccess: () => {
      toast({
        title: "Customer Updated",
        description: "Wholesale customer has been updated successfully",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/customers"] });
      setDialogOpen(false);
      setEditingCustomer(null);
      form.reset();
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update customer",
        variant: "destructive",
      });
    },
  });

  const handleCustomerSubmit = (data: z.infer<typeof insertWholesaleCustomerSchema>) => {
    if (editingCustomer) {
      updateCustomerMutation.mutate({ id: editingCustomer.id, data });
    } else {
      createCustomerMutation.mutate(data);
    }
  };

  const handleEditCustomer = (customer: WholesaleCustomer) => {
    setEditingCustomer(customer);
    form.reset({
      businessName: customer.businessName,
      contactName: customer.contactName,
      email: customer.email,
      phone: customer.phone,
      allowOnlinePayment: customer.allowOnlinePayment,
      allowCardPayment: customer.allowCardPayment ?? true,
      paymentReminders: customer.paymentReminders ?? true,
    });
    setDialogOpen(true);
  };

  const handleAddNewCustomer = () => {
    setEditingCustomer(null);
    form.reset({
      businessName: "",
      contactName: "",
      email: "",
      phone: "",
      allowOnlinePayment: true,
      allowCardPayment: false,
      paymentReminders: true,
    });
    setDialogOpen(true);
  };

  const togglePaymentMutation = useMutation({
    mutationFn: async ({ id, ...flags }: { id: string; allowOnlinePayment?: boolean; allowCardPayment?: boolean }) => {
      return await apiRequest("PATCH", `/api/wholesale/customers/${id}`, flags);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/customers"] });
      toast({
        title: "Updated",
        description: "Payment settings updated successfully",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update settings",
        variant: "destructive",
      });
    },
  });

  const deleteCustomerMutation = useMutation({
    mutationFn: async (id: string) => {
      return await apiRequest("DELETE", `/api/wholesale/customers/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/customers"] });
      toast({
        title: "Customer Deleted",
        description: "Wholesale customer has been deleted successfully",
      });
      setDeleteDialogOpen(false);
      setCustomerToDelete(null);
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to delete customer",
        variant: "destructive",
      });
    },
  });

  const updateEmailsMutation = useMutation({
    mutationFn: async ({ id, emails }: { id: string; emails: string[] }) => {
      return await apiRequest("PATCH", `/api/wholesale/customers/${id}`, { emails });
    },
    onSuccess: (data, variables) => {
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/customers"] });
      
      // Update the selectedCustomer to reflect the new emails immediately
      if (selectedCustomer && selectedCustomer.id === variables.id) {
        setSelectedCustomer({ ...selectedCustomer, emails: variables.emails });
      }
      
      toast({
        title: "Updated",
        description: "Authorized emails updated successfully",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update emails",
        variant: "destructive",
      });
    },
  });

  const sendTemplateMutation = useMutation({
    mutationFn: async (email: string) => {
      return await apiRequest("POST", "/api/wholesale/customers/send-template", { email });
    },
    onSuccess: () => {
      toast({
        title: "Template Sent",
        description: "The CSV template has been sent to your email",
      });
      setTemplateDialogOpen(false);
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to send template",
        variant: "destructive",
      });
    },
  });

  const importCsvMutation = useMutation({
    mutationFn: async (csvData: any[]) => {
      return await apiRequest("POST", "/api/wholesale/customers/import", { csvData });
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/customers"] });
      setImportResult({ imported: data.imported, failed: data.failed, locationsAdded: data.locationsAdded, usersCreated: data.usersCreated });
      setImportErrors(data.errors || []);
      
      if (data.failed === 0) {
        const locationMsg = data.locationsAdded > 0 ? ` with ${data.locationsAdded} location(s)` : '';
        toast({
          title: "Import Complete",
          description: `Successfully imported ${data.imported} customer(s)${locationMsg}.`,
        });
        setImportDialogOpen(false);
        setCsvFile(null);
        setImportResult(null);
        setImportErrors([]);
      }
    },
    onError: (error: any) => {
      toast({
        title: "Import Failed",
        description: error.message || "Failed to import customers",
        variant: "destructive",
      });
    },
  });

  // Location query and mutations
  const { data: locations } = useQuery<WholesaleLocation[]>({
    queryKey: ["/api/wholesale/customers", selectedCustomer?.id, "locations"],
    enabled: !!selectedCustomer && locationDialogOpen,
  });

  // Extended validation schema for location form - require key fields.
  // Location name is OPTIONAL: most customers are single-location, and naming their
  // only site is busywork — blank becomes "Main Location".
  const locationFormSchema = insertWholesaleLocationSchema.extend({
    locationName: z.string().optional().default(""),
    address: z.string().min(1, "Street address is required"),
    city: z.string().min(1, "City is required"),
    state: z.string().min(1, "State is required").max(2, "Use 2-letter state code"),
    zipCode: z.string().min(1, "ZIP code is required"),
  });

  const locationForm = useForm<z.infer<typeof locationFormSchema>>({
    resolver: zodResolver(locationFormSchema),
    defaultValues: {
      customerId: "",
      locationName: "",
      address: "",
      city: "",
      state: "",
      zipCode: "",
      contactName: "",
      contactPhone: "",
      contactEmail: "",
      driverNotes: "",
    },
  });

  const createLocationMutation = useMutation({
    mutationFn: async (data: z.infer<typeof insertWholesaleLocationSchema>) => {
      if (!selectedCustomer) throw new Error("No customer selected");
      return await apiRequest("POST", `/api/wholesale/customers/${selectedCustomer.id}/locations`, data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/customers", selectedCustomer?.id, "locations"] });
      toast({
        title: "Location Created",
        description: "Delivery location has been created successfully",
      });
      locationForm.reset();
      setEditingLocation(null);
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to create location",
        variant: "destructive",
      });
    },
  });

  const updateLocationMutation = useMutation({
    mutationFn: async ({ id, data }: { id: string; data: Partial<z.infer<typeof insertWholesaleLocationSchema>> }) => {
      if (!selectedCustomer) throw new Error("No customer selected");
      return await apiRequest("PATCH", `/api/wholesale/customers/${selectedCustomer.id}/locations/${id}`, data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/customers", selectedCustomer?.id, "locations"] });
      toast({
        title: "Location Updated",
        description: "Delivery location has been updated successfully",
      });
      locationForm.reset();
      setEditingLocation(null);
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to update location",
        variant: "destructive",
      });
    },
  });

  const deleteLocationMutation = useMutation({
    mutationFn: async (id: string) => {
      if (!selectedCustomer) throw new Error("No customer selected");
      await apiRequest("DELETE", `/api/wholesale/customers/${selectedCustomer.id}/locations/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/wholesale/customers", selectedCustomer?.id, "locations"] });
      toast({
        title: "Location Deleted",
        description: "Delivery location has been deleted successfully",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Error",
        description: error.message || "Failed to delete location",
        variant: "destructive",
      });
    },
  });

  const handleLocationSubmit = (data: z.infer<typeof insertWholesaleLocationSchema>) => {
    data = { ...data, locationName: (data.locationName || "").trim() || "Main Location" };
    if (editingLocation) {
      updateLocationMutation.mutate({ id: editingLocation.id, data });
    } else {
      createLocationMutation.mutate({ ...data, customerId: selectedCustomer!.id });
    }
  };

  // The edit form lives BELOW the location list; on long lists (Evergreens: 14 stores)
  // it's off-screen, so tapping the pencil looked like a dead button.
  const locationFormRef = useRef<HTMLDivElement>(null);

  const handleEditLocation = (location: WholesaleLocation) => {
    setEditingLocation(location);
    setTimeout(() => locationFormRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 0);
    locationForm.reset({
      customerId: location.customerId,
      locationName: location.locationName,
      address: location.address,
      city: location.city,
      state: location.state,
      zipCode: location.zipCode,
      contactName: location.contactName || "",
      contactPhone: location.contactPhone || "",
      contactEmail: (location as any).contactEmail || "",
      driverNotes: (location as any).driverNotes || "",
    });
  };

  const handleAddEmail = () => {
    if (!selectedCustomer || !newEmail) return;
    
    // Basic email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(newEmail)) {
      toast({
        title: "Invalid Email",
        description: "Please enter a valid email address",
        variant: "destructive",
      });
      return;
    }

    const currentEmails = selectedCustomer.emails || [];
    if (currentEmails.includes(newEmail)) {
      toast({
        title: "Duplicate Email",
        description: "This email is already authorized",
        variant: "destructive",
      });
      return;
    }

    const updatedEmails = [...currentEmails, newEmail];
    updateEmailsMutation.mutate({ id: selectedCustomer.id, emails: updatedEmails });
    setNewEmail("");
  };

  const handleRemoveEmail = (email: string) => {
    if (!selectedCustomer) return;
    
    const currentEmails = selectedCustomer.emails || [];
    const updatedEmails = currentEmails.filter(e => e !== email);
    updateEmailsMutation.mutate({ id: selectedCustomer.id, emails: updatedEmails });
  };

  const onSubmit = (data: z.infer<typeof insertWholesaleCustomerSchema>) => {
    handleCustomerSubmit(data);
  };

  const handleCsvImport = async () => {
    if (!csvFile) return;

    const text = await csvFile.text();
    const lines = text.split('\n').filter(line => line.trim());
    
    if (lines.length < 2) {
      toast({
        title: "Invalid CSV",
        description: "CSV file must have a header row and at least one data row",
        variant: "destructive",
      });
      return;
    }

    const headers = lines[0].split(',').map(h => h.trim().replace(/"/g, ''));
    const csvData = lines.slice(1).map(line => {
      // Proper CSV parsing that handles empty values and quoted strings
      const values: string[] = [];
      let current = '';
      let inQuotes = false;
      
      for (let i = 0; i < line.length; i++) {
        const char = line[i];
        
        if (char === '"') {
          if (inQuotes && line[i + 1] === '"') {
            current += '"';
            i++;
          } else {
            inQuotes = !inQuotes;
          }
        } else if (char === ',' && !inQuotes) {
          values.push(current.trim());
          current = '';
        } else {
          current += char;
        }
      }
      values.push(current.trim());
      
      const row: any = {};
      headers.forEach((header, index) => {
        row[header] = values[index] || '';
      });
      return row;
    });

    importCsvMutation.mutate(csvData);
  };

  return (
    <StaffLayout>
      <div className="max-w-7xl mx-auto px-6 py-12">
        <div className="flex items-center justify-between mb-8">
          <div>
            <h1 className="text-2xl font-bold mb-2" style={{ fontFamily: 'var(--font-heading)' }}>
              Wholesale Customers
            </h1>
            <p className="text-muted-foreground">
              Manage wholesale customer accounts
            </p>
          </div>
          <div className="flex gap-2">
            <Dialog open={templateDialogOpen} onOpenChange={setTemplateDialogOpen}>
              {isAdmin && (
              <DialogTrigger asChild>
                <Button variant="outline" data-testid="button-email-template">
                  <FileDown className="w-4 h-4 mr-2" />
                  Email Template
                </Button>
              </DialogTrigger>
              )}
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Email CSV Template</DialogTitle>
                  <DialogDescription>
                    Send the wholesale customer import template to your email
                  </DialogDescription>
                </DialogHeader>
                <div className="space-y-4">
                  <div>
                    <Label htmlFor="template-email">Email Address</Label>
                    <Input
                      id="template-email"
                      type="email"
                      value={templateEmail}
                      onChange={(e) => setTemplateEmail(e.target.value)}
                      placeholder="your@email.com"
                      data-testid="input-template-email"
                    />
                  </div>
                </div>
                <DialogFooter>
                  <Button
                    variant="outline"
                    onClick={() => setTemplateDialogOpen(false)}
                    data-testid="button-cancel-template"
                  >
                    Cancel
                  </Button>
                  <Button
                    onClick={() => sendTemplateMutation.mutate(templateEmail)}
                    disabled={sendTemplateMutation.isPending || !templateEmail}
                    data-testid="button-send-template"
                  >
                    {sendTemplateMutation.isPending ? (
                      <>
                        <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                        Sending...
                      </>
                    ) : (
                      <>
                        <Mail className="w-4 h-4 mr-2" />
                        Send Template
                      </>
                    )}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>

            <Dialog open={importDialogOpen} onOpenChange={(open) => {
              setImportDialogOpen(open);
              if (!open) {
                setCsvFile(null);
                setImportResult(null);
                setImportErrors([]);
              }
            }}>
              {isAdmin && (
              <DialogTrigger asChild>
                <Button variant="outline" data-testid="button-import-csv">
                  <Upload className="w-4 h-4 mr-2" />
                  Import CSV
                </Button>
              </DialogTrigger>
              )}
              <DialogContent className="sm:max-w-[550px]">
                <DialogHeader>
                  <DialogTitle>Import Wholesale Customers</DialogTitle>
                  <DialogDescription>
                    Upload a CSV file to bulk import wholesale customers
                  </DialogDescription>
                </DialogHeader>
                <div className="space-y-4">
                  {importResult && (
                    <div className="rounded-md border p-4 space-y-2">
                      <div className="flex items-center gap-4 text-sm">
                        <span className="text-green-600 font-medium">Imported: {importResult.imported}</span>
                        {importResult.failed > 0 && (
                          <span className="text-red-600 font-medium">Failed: {importResult.failed}</span>
                        )}
                        {importResult.locationsAdded > 0 && (
                          <span className="text-muted-foreground">Locations: {importResult.locationsAdded}</span>
                        )}
                        {importResult.usersCreated > 0 && (
                          <span className="text-muted-foreground">Users: {importResult.usersCreated}</span>
                        )}
                      </div>
                      {importErrors.length > 0 && (
                        <div className="mt-2">
                          <p className="text-sm font-medium text-red-600 mb-1">Errors:</p>
                          <div className="max-h-40 overflow-y-auto text-sm bg-muted rounded p-2 space-y-1">
                            {importErrors.map((error, index) => (
                              <p key={index} className="text-red-600">{error}</p>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                  <div>
                    <Label htmlFor="csv-file">CSV File</Label>
                    <Input
                      id="csv-file"
                      type="file"
                      accept=".csv"
                      onChange={(e) => setCsvFile(e.target.files?.[0] || null)}
                      data-testid="input-csv-file"
                    />
                    <p className="text-sm text-muted-foreground mt-2">
                      Required columns: businessName, contactName, email, phone, address. Optional: additionalEmails (pipe-separated), allowOnlinePayment. Location columns: locationName, locationAddress, locationCity, locationState, locationZipCode, locationContactName, locationContactPhone.
                    </p>
                    <p className="text-sm text-muted-foreground mt-1">
                      Multiple rows with the same business name will be grouped as one customer with multiple locations and combined emails.
                    </p>
                  </div>
                </div>
                <DialogFooter>
                  <Button
                    variant="outline"
                    onClick={() => {
                      setImportDialogOpen(false);
                      setCsvFile(null);
                      setImportResult(null);
                      setImportErrors([]);
                    }}
                    data-testid="button-cancel-import"
                  >
                    {importResult ? "Close" : "Cancel"}
                  </Button>
                  {!importResult && (
                    <Button
                      onClick={handleCsvImport}
                      disabled={importCsvMutation.isPending || !csvFile}
                      data-testid="button-confirm-import"
                    >
                      {importCsvMutation.isPending ? (
                        <>
                          <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                          Importing...
                        </>
                      ) : (
                        <>
                          <Upload className="w-4 h-4 mr-2" />
                          Import Customers
                        </>
                      )}
                    </Button>
                  )}
                </DialogFooter>
              </DialogContent>
            </Dialog>

            {isAdmin && (
            <Button onClick={handleAddNewCustomer} data-testid="button-add-customer">
              <Plus className="w-4 h-4 mr-2" />
              Add Customer
            </Button>
            )}

            <Dialog open={dialogOpen} onOpenChange={(open) => {
              setDialogOpen(open);
              if (!open) {
                setEditingCustomer(null);
                form.reset();
              }
            }}>
              <DialogContent className="sm:max-w-[500px]">
                <DialogHeader>
                  <DialogTitle>{editingCustomer ? "Edit Wholesale Customer" : "Add Wholesale Customer"}</DialogTitle>
                  <DialogDescription>
                    {editingCustomer ? "Update the wholesale customer account details" : "Create a new wholesale customer account"}
                  </DialogDescription>
                </DialogHeader>
                <Form {...form}>
                  <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                    <FormField
                      control={form.control}
                      name="businessName"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Business Name</FormLabel>
                          <FormControl>
                            <Input {...field} data-testid="input-business-name" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="contactName"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Contact Name</FormLabel>
                          <FormControl>
                            <Input {...field} data-testid="input-contact-name" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="email"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Primary Email</FormLabel>
                          <FormControl>
                            {/* `multiple` lets the browser accept "a@x.com, b@y.com" — the
                                account email may list several addresses, like a location's. */}
                            <Input type="email" multiple placeholder="Separate several with commas" {...field} data-testid="input-email" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="phone"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Phone</FormLabel>
                          <FormControl>
                            <Input {...field} data-testid="input-phone" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="allowOnlinePayment"
                      render={({ field }) => (
                        <FormItem className="flex flex-row items-center justify-between rounded-lg border p-3">
                          <div className="space-y-0.5">
                            <FormLabel>Bank transfer (ACH)</FormLabel>
                            <p className="text-sm text-muted-foreground">
                              Pay invoices online by bank transfer. Turn both methods off
                              for invoice-only terms or a credit hold.
                            </p>
                          </div>
                          <FormControl>
                            <Switch
                              checked={field.value}
                              onCheckedChange={field.onChange}
                              data-testid="switch-allow-online-payment"
                            />
                          </FormControl>
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="allowCardPayment"
                      render={({ field }) => (
                        <FormItem className="flex flex-row items-center justify-between rounded-lg border p-3">
                          <div className="space-y-0.5">
                            <FormLabel>Credit card</FormLabel>
                            <p className="text-sm text-muted-foreground">
                              Pay invoices online by card. Turn off where the card fee
                              isn't worth it on big invoices.
                            </p>
                          </div>
                          <FormControl>
                            <Switch
                              checked={field.value !== false}
                              onCheckedChange={field.onChange}
                              data-testid="switch-allow-card-payment"
                            />
                          </FormControl>
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="paymentReminders"
                      render={({ field }) => (
                        <FormItem className="flex flex-row items-center justify-between rounded-lg border p-3">
                          <div className="space-y-0.5">
                            <FormLabel>Overdue reminders</FormLabel>
                            <p className="text-sm text-muted-foreground">
                              Email a reminder when an invoice is due, a week overdue, then
                              every week until it's paid. Turn off for accounts you handle in person.
                            </p>
                          </div>
                          <FormControl>
                            <Switch
                              checked={field.value !== false}
                              onCheckedChange={field.onChange}
                              data-testid="switch-payment-reminders"
                            />
                          </FormControl>
                        </FormItem>
                      )}
                    />
                    <DialogFooter>
                      <Button 
                        type="button" 
                        variant="outline" 
                        onClick={() => {
                          setDialogOpen(false);
                          setEditingCustomer(null);
                          form.reset();
                        }}
                        data-testid="button-cancel"
                      >
                        Cancel
                      </Button>
                      <Button 
                        type="submit" 
                        disabled={createCustomerMutation.isPending || updateCustomerMutation.isPending}
                        data-testid="button-submit"
                      >
                        {(createCustomerMutation.isPending || updateCustomerMutation.isPending) ? (
                          <>
                            <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                            {editingCustomer ? "Updating..." : "Creating..."}
                          </>
                        ) : (
                          editingCustomer ? "Update Customer" : "Create Customer"
                        )}
                      </Button>
                    </DialogFooter>
                  </form>
                </Form>
              </DialogContent>
            </Dialog>
          </div>
        </div>

        <ContactRequestsPanel />
        <Card>
                <CardHeader>
                  <CardTitle style={{ fontFamily: 'var(--font-heading)' }}>Wholesale Customers</CardTitle>
                  <CardDescription>Manage your B2B customer relationships</CardDescription>
                </CardHeader>
                <CardContent>
                  {isLoading ? (
                    <div className="flex items-center justify-center py-12">
                      <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
                    </div>
                  ) : customers && customers.length > 0 ? (
                    <div className="overflow-x-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Business Name</TableHead>
                            <TableHead>Contact</TableHead>
                            <TableHead>Email</TableHead>
                            <TableHead>Phone</TableHead>
                            <TableHead>Bank (ACH)</TableHead>
                            <TableHead>Card</TableHead>
                            <TableHead className="text-right">Actions</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {customers.map((customer) => (
                            <TableRow key={customer.id} data-testid={`customer-${customer.id}`}>
                              <TableCell className="font-medium">
                                <WholesaleCustomerLink id={customer.id}>{customer.businessName}</WholesaleCustomerLink>
                              </TableCell>
                              <TableCell className="text-muted-foreground">
                                {customer.contactName}
                              </TableCell>
                              <TableCell className="text-muted-foreground">
                                {customer.email}
                              </TableCell>
                              <TableCell className="text-muted-foreground">
                                {customer.phone}
                              </TableCell>
                              <TableCell>
                                <Switch
                                  id={`payment-${customer.id}`}
                                  checked={customer.allowOnlinePayment}
                                  onCheckedChange={(checked) => {
                                    togglePaymentMutation.mutate({ id: customer.id, allowOnlinePayment: checked });
                                  }}
                                  disabled={!isAdmin || togglePaymentMutation.isPending}
                                  data-testid={`switch-payment-${customer.id}`}
                                />
                              </TableCell>
                              <TableCell>
                                <Switch
                                  id={`card-${customer.id}`}
                                  checked={customer.allowCardPayment !== false}
                                  onCheckedChange={(checked) => {
                                    togglePaymentMutation.mutate({ id: customer.id, allowCardPayment: checked });
                                  }}
                                  disabled={!isAdmin || togglePaymentMutation.isPending}
                                  data-testid={`switch-card-${customer.id}`}
                                />
                              </TableCell>
                              <TableCell className="text-right">
                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <Button variant="ghost" size="icon" data-testid={`button-actions-${customer.id}`}>
                                      <MoreHorizontal className="w-4 h-4" />
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end">
                                    {isAdmin && (
                                    <DropdownMenuItem
                                      onClick={() => handleEditCustomer(customer)}
                                      data-testid={`button-edit-customer-${customer.id}`}
                                    >
                                      <Edit className="w-4 h-4 mr-2" />
                                      Edit Customer
                                    </DropdownMenuItem>
                                    )}
                                    <DropdownMenuItem
                                      onClick={() => {
                                        setSelectedCustomer(customer);
                                        setEmailDialogOpen(true);
                                      }}
                                      data-testid={`button-manage-emails-${customer.id}`}
                                    >
                                      <Mail className="w-4 h-4 mr-2" />
                                      Authorized contacts
                                    </DropdownMenuItem>
                                    <DropdownMenuItem
                                      onClick={() => {
                                        setSelectedCustomer(customer);
                                        setEditingLocation(null);
                                        locationForm.reset({
                                          customerId: customer.id,
                                          locationName: "",
                                          address: "",
                                          city: "",
                                          state: "",
                                          zipCode: "",
                                          contactName: "",
                                          contactPhone: "",
                                        });
                                        setLocationDialogOpen(true);
                                      }}
                                      data-testid={`button-manage-locations-${customer.id}`}
                                    >
                                      <MapPin className="w-4 h-4 mr-2" />
                                      Manage Locations
                                    </DropdownMenuItem>
                                    <DropdownMenuItem
                                      onClick={() => {
                                        setSelectedCustomer(customer);
                                        setPricingDialogOpen(true);
                                      }}
                                      data-testid={`button-manage-pricing-${customer.id}`}
                                    >
                                      <DollarSign className="w-4 h-4 mr-2" />
                                      Pricing
                                    </DropdownMenuItem>
                                    {isAdmin && (
                                    <DropdownMenuItem
                                      onClick={() => {
                                        setCustomerToDelete(customer);
                                        setDeleteDialogOpen(true);
                                      }}
                                      className="text-destructive focus:text-destructive"
                                      data-testid={`button-delete-customer-${customer.id}`}
                                    >
                                      <Trash2 className="w-4 h-4 mr-2" />
                                      Delete Customer
                                    </DropdownMenuItem>
                                    )}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  ) : (
                    <div className="text-center py-12">
                      <p className="text-muted-foreground">No customers yet</p>
                    </div>
                  )}
                </CardContent>
              </Card>
      </div>

      {/* Authorized contacts (logins) for the selected store */}
      <AuthorizedContactsDialog customer={selectedCustomer} open={emailDialogOpen} onOpenChange={setEmailDialogOpen} />

      {/* Per-customer price overrides — same data the wholesale units page edits unit-first */}
      <CustomerPricingDialog customer={selectedCustomer} open={pricingDialogOpen} onOpenChange={setPricingDialogOpen} canEdit={canEditPricing} />

      {/* Location Management Dialog */}
      <Dialog open={locationDialogOpen} onOpenChange={(open) => {
        setLocationDialogOpen(open);
        if (!open) {
          setEditingLocation(null);
          locationForm.reset();
        }
      }}>
        <DialogContent className="sm:max-w-[600px] max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Manage Delivery Locations</DialogTitle>
            <DialogDescription>
              {selectedCustomer?.businessName} - Add or manage delivery locations for this customer
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-6">
            {/* Existing Locations */}
            {locations && locations.length > 0 && (
              <div>
                <Label className="text-sm font-medium">Existing Locations</Label>
                <div className="mt-2 space-y-2">
                  {locations.map((location) => (
                    <Card key={location.id} className="p-4">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1">
                          <div className="font-medium">{location.locationName || '(No name)'}</div>
                          {(location.address || location.city || location.state || location.zipCode) ? (
                            <div className="text-sm text-muted-foreground mt-1">
                              {location.address && <div>{location.address}</div>}
                              {(location.city || location.state || location.zipCode) && (
                                <div>
                                  {[location.city, location.state].filter(Boolean).join(', ')}
                                  {location.zipCode && ` ${location.zipCode}`}
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="text-sm text-muted-foreground mt-1 italic">No address</div>
                          )}
                          {(location.contactName || (location as any).contactEmail) && (
                            <div className="text-sm text-muted-foreground mt-2">
                              <div className="font-medium">Contact:</div>
                              {location.contactName && <div>{location.contactName}</div>}
                              {location.contactPhone && <div>{location.contactPhone}</div>}
                              {(location as any).contactEmail && <div>{(location as any).contactEmail}</div>}
                            </div>
                          )}
                          {(location as any).driverNotes && (
                            <div className="text-sm text-muted-foreground mt-2" data-testid={`text-location-driver-notes-${location.id}`}>
                              <span className="font-medium">Driver notes:</span> {(location as any).driverNotes}
                            </div>
                          )}
                        </div>
                        <div className="flex gap-2">
                          <Button
                            variant="outline"
                            size="icon"
                            onClick={() => handleEditLocation(location)}
                            data-testid={`button-edit-location-${location.id}`}
                          >
                            <Edit className="w-4 h-4" />
                          </Button>
                          <Button
                            variant="outline"
                            size="icon"
                            onClick={() => {
                              if (confirm('Are you sure you want to delete this location?')) {
                                deleteLocationMutation.mutate(location.id);
                              }
                            }}
                            disabled={deleteLocationMutation.isPending}
                            data-testid={`button-delete-location-${location.id}`}
                          >
                            <X className="w-4 h-4" />
                          </Button>
                        </div>
                      </div>
                    </Card>
                  ))}
                </div>
              </div>
            )}

            {/* Add/Edit Location Form */}
            <div ref={locationFormRef}>
              <Label className="text-sm font-medium">
                {editingLocation ? `Edit Location — ${editingLocation.locationName}` : 'Add New Location'}
              </Label>
              <Form {...locationForm}>
                <form onSubmit={locationForm.handleSubmit(handleLocationSubmit)} className="space-y-4 mt-2">
                  <FormField
                    control={locationForm.control}
                    name="locationName"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Location Name (optional — for multi-location customers)</FormLabel>
                        <FormControl>
                          <Input {...field} placeholder="Leave blank for a single location" data-testid="input-location-name" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <AddressAutofillFields
                    addressValue={locationForm.watch("address") || ""}
                    cityValue={locationForm.watch("city") || ""}
                    stateValue={locationForm.watch("state") || ""}
                    zipCodeValue={locationForm.watch("zipCode") || ""}
                    onAddressChange={(val) => locationForm.setValue("address", val, { shouldDirty: true, shouldValidate: true })}
                    onCityChange={(val) => locationForm.setValue("city", val, { shouldDirty: true, shouldValidate: true })}
                    onStateChange={(val) => locationForm.setValue("state", val, { shouldDirty: true, shouldValidate: true })}
                    onZipCodeChange={(val) => locationForm.setValue("zipCode", val, { shouldDirty: true, shouldValidate: true })}
                    addressPlaceholder="Start typing an address..."
                    cityPlaceholder="Seattle"
                    statePlaceholder="WA"
                    zipPlaceholder="98101"
                    addressTestId="input-location-address"
                    cityTestId="input-location-city"
                    stateTestId="input-location-state"
                    zipTestId="input-location-zip"
                    addressError={locationForm.formState.errors.address?.message}
                    cityError={locationForm.formState.errors.city?.message}
                    stateError={locationForm.formState.errors.state?.message}
                    zipError={locationForm.formState.errors.zipCode?.message}
                  />
                  <FormField
                    control={locationForm.control}
                    name="contactName"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Contact Name (Optional)</FormLabel>
                        <FormControl>
                          <Input {...field} value={field.value || ""} placeholder="John Smith" data-testid="input-location-contact-name" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={locationForm.control}
                    name="contactPhone"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Contact Phone (Optional)</FormLabel>
                        <FormControl>
                          <Input {...field} value={field.value || ""} placeholder="206-555-0100" data-testid="input-location-contact-phone" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={locationForm.control}
                    name="contactEmail"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Invoice Email (Optional)</FormLabel>
                        <FormControl>
                          <Input {...field} type="email" multiple value={field.value || ""} placeholder="Invoices for this location go here — separate several with commas" data-testid="input-location-contact-email" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  {/* Our own notes for the driver (owner, 2026-09-22) — shown in Driver
                      Mode next to whatever the customer wrote; the customer never sees them. */}
                  <FormField
                    control={locationForm.control}
                    name="driverNotes"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Driver Notes (internal)</FormLabel>
                        <FormControl>
                          <Textarea {...field} value={field.value || ""} rows={2} placeholder="Alley door, cooler on the left, ask for the manager on Tuesdays…" data-testid="textarea-location-driver-notes" />
                        </FormControl>
                        <p className="text-xs text-muted-foreground">Shown to the driver in Driver Mode. The customer never sees this.</p>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <div className="flex gap-2">
                    {editingLocation && (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => {
                          setEditingLocation(null);
                          locationForm.reset({
                            customerId: selectedCustomer!.id,
                            locationName: "",
                            address: "",
                            city: "",
                            state: "",
                            zipCode: "",
                            contactName: "",
                            contactPhone: "",
                            contactEmail: "",
                            driverNotes: "",
                          });
                        }}
                        data-testid="button-cancel-edit-location"
                      >
                        Cancel Edit
                      </Button>
                    )}
                    <Button
                      type="submit"
                      disabled={createLocationMutation.isPending || updateLocationMutation.isPending}
                      data-testid="button-save-location"
                    >
                      {(createLocationMutation.isPending || updateLocationMutation.isPending) ? (
                        <>
                          <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                          Saving...
                        </>
                      ) : (
                        <>
                          <Plus className="w-4 h-4 mr-2" />
                          {editingLocation ? 'Update Location' : 'Add Location'}
                        </>
                      )}
                    </Button>
                  </div>
                </form>
              </Form>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setLocationDialogOpen(false)} data-testid="button-close-location-dialog">
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Wholesale Customer</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete <strong>{customerToDelete?.businessName}</strong>? 
              This will also delete all associated locations. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-cancel-delete">Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (customerToDelete) {
                  deleteCustomerMutation.mutate(customerToDelete.id);
                }
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deleteCustomerMutation.isPending}
              data-testid="button-confirm-delete"
            >
              {deleteCustomerMutation.isPending ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  Deleting...
                </>
              ) : (
                "Delete"
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </StaffLayout>
  );
}
