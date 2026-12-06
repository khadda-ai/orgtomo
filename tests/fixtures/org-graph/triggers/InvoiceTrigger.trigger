trigger InvoiceTrigger on Invoice__c (before insert, before update, after update) {
    if (Trigger.isBefore) {
        InvoiceService.applyDiscount(Trigger.new);
    }
}
