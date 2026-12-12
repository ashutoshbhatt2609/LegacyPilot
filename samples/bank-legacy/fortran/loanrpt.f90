! =================================================================
! loanrpt - prints an amortization summary for the loan book
! =================================================================
program loanrpt
  implicit none
  double precision :: princ(3), rate(3), pay, tint
  integer :: term(3), i, ierr
  data princ /20000.0d0, 150000.0d0, 5000.0d0/
  data rate  /0.065d0, 0.0425d0, 0.0d0/
  data term  /60, 360, 12/

  write(*,'(a)') 'LOAN  PRINCIPAL      RATE  TERM     PAYMENT   TOTAL INT'
  do i = 1, 3
    call amort(princ(i), rate(i), term(i), pay, tint, ierr)
    if (ierr /= 0) then
      write(*,'(i4,a)') i, '  INVALID LOAN PARAMETERS'
    else
      write(*,'(i4,f11.2,f10.4,i6,f12.2,f12.2)') i, princ(i), rate(i), term(i), pay, tint
    end if
  end do
end program loanrpt
