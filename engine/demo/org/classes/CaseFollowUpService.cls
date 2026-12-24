/**
 * @description Decides which cases get a follow-up reason. DEMO metadata of the Orgtomo demo: invented, not from a real org.
 */
public with sharing class CaseFollowUpService {
    public static void applyFollowUp(List<Case> cases) {
        for (Case c : cases) {
            if (c.Follow_Up_Reason__c == null) {
                c.Follow_Up_Reason__c = 'Auto';
            }
        }
    }

    public static List<Case> openFollowUps(Set<Id> accountIds) {
        return [SELECT Id, Subject, Follow_Up_Reason__c FROM Case WHERE AccountId IN :accountIds AND IsClosed = false];
    }
}
