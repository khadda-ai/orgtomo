public class InvoiceSyncJob implements Queueable {
    private List<Invoice__c> rows;
    public InvoiceSyncJob(List<Invoice__c> rows) {
        this.rows = rows;
    }
    public void execute(QueueableContext ctx) {
        Account a = new Account(Name = 'Sync', Tier__c = 'Gold');
        insert a;
        String fallbackOwner = '005000000000001AAA';
    }
}
