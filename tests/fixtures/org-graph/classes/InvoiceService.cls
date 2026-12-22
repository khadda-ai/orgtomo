public with sharing class InvoiceService {
    public static void applyDiscount(List<Invoice__c> invoices) {
        for (Invoice__c inv : invoices) {
            if (inv.Status__c == 'Open' && inv.Account__r.Tier__c == 'Gold') {
                inv.Amount__c = inv.Amount__c * 0.9;
            }
        }
    }

    public static List<Invoice__c> openFor(Id accountId) {
        return [SELECT Id, Amount__c, Status__c, // open ones don't close themselves [see ABC-123]
                       Account__r.Name
                FROM Invoice__c
                WHERE Account__c = :accountId AND Status__c = 'Open'];
    }

    public static void closeAll(List<Invoice__c> invoices) {
        for (Invoice__c inv : invoices) {
            inv.Status__c = 'Closed';
        }
        update invoices;
        System.enqueueJob(new InvoiceSyncJob(invoices));
    }

    public static List<SObject> search(String objectName) {
        return Database.query('SELECT Id FROM ' + objectName);
    }
}
