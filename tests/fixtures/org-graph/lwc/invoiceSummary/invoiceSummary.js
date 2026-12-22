import { LightningElement, api, wire } from 'lwc';
import openFor from '@salesforce/apex/InvoiceService.openFor';
import AMOUNT from '@salesforce/schema/Invoice__c.Amount__c';
import TITLE from '@salesforce/label/c.Invoice_Title';

export default class InvoiceSummary extends LightningElement {
    @api recordId;
    title = TITLE;
    amountField = AMOUNT;
    @wire(openFor, { accountId: '$recordId' }) invoices;
}
