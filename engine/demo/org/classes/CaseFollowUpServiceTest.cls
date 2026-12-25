@IsTest
private class CaseFollowUpServiceTest {
    @IsTest
    static void setsReasonInBulk() {
        List<Case> cases = new List<Case>();
        for (Integer i = 0; i < 200; i++) {
            cases.add(new Case(Subject = 'Orgtomo demo follow-up case ' + i, Priority = 'High'));
        }
        Test.startTest();
        CaseFollowUpService.applyFollowUp(cases);
        Test.stopTest();
        Assert.areEqual('Auto', cases[0].Follow_Up_Reason__c, 'High priority cases get a follow-up reason');
    }
}
