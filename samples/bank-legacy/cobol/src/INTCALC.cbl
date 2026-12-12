       IDENTIFICATION DIVISION.
       PROGRAM-ID. INTCALC.
       AUTHOR. RETAIL-BANKING-SYSTEMS.
      *----------------------------------------------------------------*
      * INTCALC - MONTHLY INTEREST CALCULATION                         *
      *   CALLED BY MTHEND ONCE PER ACCOUNT AT MONTH END.              *
      *   RULES:                                                       *
      *    - ONLY ACTIVE ACCOUNTS ACCRUE INTEREST                      *
      *    - TIER BONUS: BAL <  1,000.00         +0.0000              *
      *                  BAL < 10,000.00         +0.0025              *
      *                  OTHERWISE               +0.0050              *
      *    - LOANS ACCRUE INTEREST AS A CHARGE (NEGATIVE AMOUNT)       *
      *    - POSITIVE INTEREST IS NEVER LESS THAN 0.01                 *
      *----------------------------------------------------------------*
       ENVIRONMENT DIVISION.
       DATA DIVISION.
       WORKING-STORAGE SECTION.
       01  WS-EFFECTIVE-RATE           PIC 9V9(6)     VALUE ZERO.
       01  WS-TIER-BONUS               PIC 9V9(4)     VALUE ZERO.
       01  WS-MONTHLY-RATE             PIC 9V9(8)     VALUE ZERO.
       01  WS-TIER-1-LIMIT             PIC 9(7)V99    VALUE 1000.00.
       01  WS-TIER-2-LIMIT             PIC 9(7)V99    VALUE 10000.00.
       LINKAGE SECTION.
       COPY ACCTREC.
       COPY INTREC.
       PROCEDURE DIVISION USING ACCOUNT-RECORD INTEREST-RESULT.
       0000-MAIN.
           MOVE ZERO TO INT-AMOUNT INT-APPLIED-RATE
           SET INT-RC-OK TO TRUE
           IF NOT ACCT-ACTIVE
               SET INT-RC-NO-INTEREST TO TRUE
               GO TO 0000-EXIT
           END-IF
           IF ACCT-BASE-RATE = ZERO
               SET INT-RC-INVALID TO TRUE
               GO TO 0000-EXIT
           END-IF
           PERFORM 1000-DETERMINE-TIER
           PERFORM 2000-COMPUTE-INTEREST.
       0000-EXIT.
           GOBACK.
      *
       1000-DETERMINE-TIER.
           EVALUATE TRUE
               WHEN ACCT-LOAN
                   MOVE ZERO TO WS-TIER-BONUS
               WHEN ACCT-BALANCE < WS-TIER-1-LIMIT
                   MOVE ZERO TO WS-TIER-BONUS
               WHEN ACCT-BALANCE < WS-TIER-2-LIMIT
                   MOVE 0.0025 TO WS-TIER-BONUS
               WHEN OTHER
                   MOVE 0.0050 TO WS-TIER-BONUS
           END-EVALUATE
           COMPUTE WS-EFFECTIVE-RATE = ACCT-BASE-RATE + WS-TIER-BONUS.
      *
       2000-COMPUTE-INTEREST.
           COMPUTE WS-MONTHLY-RATE = WS-EFFECTIVE-RATE / 12
           IF ACCT-LOAN
               COMPUTE INT-AMOUNT ROUNDED =
                   0 - (ACCT-BALANCE * WS-MONTHLY-RATE)
           ELSE
               IF ACCT-BALANCE > ZERO
                   COMPUTE INT-AMOUNT ROUNDED =
                       ACCT-BALANCE * WS-MONTHLY-RATE
                   IF INT-AMOUNT < 0.01
                       MOVE 0.01 TO INT-AMOUNT
                   END-IF
               ELSE
                   SET INT-RC-NO-INTEREST TO TRUE
               END-IF
           END-IF
           MOVE WS-EFFECTIVE-RATE TO INT-APPLIED-RATE.
