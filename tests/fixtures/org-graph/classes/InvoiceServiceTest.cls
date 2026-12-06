@isTest
private class InvoiceServiceTest {
    @isTest
    static void appliesDiscountForGoldAccounts() {
        Account acct = new Account(Name = 'Test Gold Account', Tier__c = 'Gold');
        insert acct;
        Invoice__c inv = new Invoice__c(Account__c = acct.Id, Amount__c = 100, Status__c = 'Open');
        insert inv;
        InvoiceService.applyDiscount(new List<Invoice__c>{ inv });
        System.assertEquals(90, inv.Amount__c);
    }
}
