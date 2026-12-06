trigger InvoiceAuditTrigger on Invoice__c (after update) {
    InvoiceService.closeAll(Trigger.new);
}
