       IDENTIFICATION DIVISION.
       PROGRAM-ID. FEECALC.
       AUTHOR. RETAIL-BANKING-SYSTEMS.
      *----------------------------------------------------------------*
      * FEECALC - MONTHLY ACCOUNT FEE ASSESSMENT                       *
      *   FEE SCHEDULE 1998, AMENDED 2004:                             *
      *    - CHECKING: 12.00 MAINTENANCE IF BAL < MINIMUM BALANCE      *
      *    - SAVINGS :  5.00 LOW BALANCE FEE IF BAL < MINIMUM BALANCE  *
      *    - OVERDRAFT: 35.00 PER OCCURRENCE, AT MOST 3 PER MONTH      *
      *    - LOAN, FROZEN AND CLOSED ACCOUNTS ARE EXEMPT               *
      *----------------------------------------------------------------*
       DATA DIVISION.
       WORKING-STORAGE SECTION.
       01  WS-FEE-SCHEDULE.
           05  WS-CHK-MAINT-FEE        PIC 9(3)V99    VALUE 12.00.
           05  WS-SAV-LOW-BAL-FEE      PIC 9(3)V99    VALUE 5.00.
           05  WS-OVERDRAFT-FEE        PIC 9(3)V99    VALUE 35.00.
           05  WS-MAX-OD-CHARGES       PIC 9(1)       VALUE 3.
       01  WS-OD-CHARGES               PIC 9(3)       VALUE ZERO.
       LINKAGE SECTION.
       COPY ACCTREC.
       COPY FEEREC.
       PROCEDURE DIVISION USING ACCOUNT-RECORD FEE-RESULT.
       MAIN-PARA.
           MOVE ZEROS TO FEE-MAINT-AMT FEE-OD-AMT FEE-TOTAL-AMT.
           MOVE SPACES TO FEE-REASON.
           IF ACCT-LOAN OR NOT ACCT-ACTIVE
               MOVE 'EXEMPT' TO FEE-REASON
               GO TO MAIN-EXIT.
           IF ACCT-CHECKING
               IF ACCT-BALANCE < ACCT-MIN-BALANCE
                   MOVE WS-CHK-MAINT-FEE TO FEE-MAINT-AMT
                   MOVE 'LOW BALANCE' TO FEE-REASON
               ELSE
                   MOVE 'WAIVED' TO FEE-REASON
           ELSE
               IF ACCT-BALANCE < ACCT-MIN-BALANCE
                   MOVE WS-SAV-LOW-BAL-FEE TO FEE-MAINT-AMT
                   MOVE 'LOW BALANCE' TO FEE-REASON.
           PERFORM CALC-OVERDRAFT.
           ADD FEE-MAINT-AMT FEE-OD-AMT GIVING FEE-TOTAL-AMT.
       MAIN-EXIT.
           GOBACK.
       CALC-OVERDRAFT.
           IF ACCT-OVERDRAFT-COUNT > WS-MAX-OD-CHARGES
               MOVE WS-MAX-OD-CHARGES TO WS-OD-CHARGES
           ELSE
               MOVE ACCT-OVERDRAFT-COUNT TO WS-OD-CHARGES.
           MULTIPLY WS-OD-CHARGES BY WS-OVERDRAFT-FEE
               GIVING FEE-OD-AMT.
